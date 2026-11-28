import GlyphIterator from './GlyphIterator';
import * as Script from '../layout/Script';

const DEFAULT_SCRIPTS = ['DFLT', 'dflt', 'latn'];

// Caches for decoded OpenType layout structures. Restructure decodes each
// table object once per font and keeps it alive on the font, so keying by
// object identity is safe and the caches stay valid across layout runs.
const coverageCache = new WeakMap(); // Coverage -> Map<glyph, coverage index>
const classDefCache = new WeakMap(); // ClassDef -> Map<glyph, class id>
const triggerMapCache = new WeakMap(); // Lookup -> Map<glyph, subtable[]> | null

function getCoverageMap(coverage) {
  let map = coverageCache.get(coverage);
  if (map === undefined) {
    map = new Map();
    switch (coverage.version) {
      case 1: {
        let glyphs = coverage.glyphs;
        for (let i = 0; i < glyphs.length; i++) {
          // Keep the first occurrence, like Array#indexOf.
          if (!map.has(glyphs[i])) {
            map.set(glyphs[i], i);
          }
        }
        break;
      }

      case 2: {
        for (let range of coverage.rangeRecords) {
          for (let glyph = range.start; glyph <= range.end; glyph++) {
            // Keep the first matching range, like the linear scan.
            if (!map.has(glyph)) {
              map.set(glyph, range.startCoverageIndex + glyph - range.start);
            }
          }
        }
        break;
      }
    }

    coverageCache.set(coverage, map);
  }

  return map;
}

function getClassDefMap(classDef) {
  let map = classDefCache.get(classDef);
  if (map === undefined) {
    map = new Map();
    for (let range of classDef.classRangeRecord) {
      for (let glyph = range.start; glyph <= range.end; glyph++) {
        // Keep the first matching range, like the linear scan.
        if (!map.has(glyph)) {
          map.set(glyph, range.class);
        }
      }
    }

    classDefCache.set(classDef, map);
  }

  return map;
}

export default class OTProcessor {
  // Whether applyLookup may change the set of glyph ids in the run. GPOS
  // only adjusts positions, so its passes never invalidate the buffer digest.
  mutatesGlyphs = true;

  constructor(font, table) {
    this.font = font;
    this.table = table;

    this.script = null;
    this.scriptTag = null;

    this.language = null;
    this.languageTag = null;

    this.features = {};
    this.lookups = {};
    this._lookupsForFeaturesCache = new Map();

    // Setup variation substitutions. FeatureVariations apply at the font's
    // current location, defaulting to the normalized origin (all-zero coords)
    // when no variation is set — matching HarfBuzz, which always evaluates them.
    // fontkit only builds a _variationProcessor once coords are applied (or for
    // CFF2), so a plain variable font would otherwise skip FeatureVariations
    // (e.g. default-location bracket-layer substitutions) entirely.
    let variationCoords = font._variationProcessor
      ? font._variationProcessor.normalizedCoords
      : font.fvar
        ? new Array(font.fvar.axis.length).fill(0)
        : null;
    this.variationsIndex = variationCoords
      ? this.findVariationsIndex(variationCoords)
      : -1;

    // initialize to default script + language
    this.selectScript();

    // current context (set by applyFeatures)
    this.glyphs = [];
    this.positions = []; // only used by GPOS
    this.ligatureID = 1;
    this.currentFeature = null;
  }

  findScript(script) {
    if (this.table.scriptList == null) {
      return null;
    }

    if (!Array.isArray(script)) {
      script = [script];
    }

    for (let s of script) {
      for (let entry of this.table.scriptList) {
        if (entry.tag === s) {
          return entry;
        }
      }
    }

    return null;
  }

  selectScript(script, language, direction) {
    let changed = false;
    let entry;
    if (!this.script || script !== this.scriptTag) {
      entry = this.findScript(script);
      if (!entry) {
        entry = this.findScript(DEFAULT_SCRIPTS);
      }

      if (!entry) {
        return this.scriptTag;
      }

      this.scriptTag = entry.tag;
      this.script = entry.script;
      this.language = null;
      this.languageTag = null;
      changed = true;
    }

    if (!direction || direction !== this.direction) {
      this.direction = direction || Script.direction(script);
    }

    if (language && language.length < 4) {
      language += ' '.repeat(4 - language.length);
    }

    if (!language || language !== this.languageTag) {
      this.language = null;

      for (let lang of this.script.langSysRecords) {
        if (lang.tag === language) {
          this.language = lang.langSys;
          this.languageTag = lang.tag;
          break;
        }
      }

      if (!this.language) {
        this.language = this.script.defaultLangSys;
        this.languageTag = null;
      }

      changed = true;
    }

    // Build a feature lookup table
    if (changed) {
      this.features = {};
      this._lookupsForFeaturesCache.clear();
      if (this.language) {
        for (let featureIndex of this.language.featureIndexes) {
          let record = this.table.featureList[featureIndex];
          let substituteFeature =
            this.substituteFeatureForVariations(featureIndex);
          this.features[record.tag] = substituteFeature || record.feature;
        }
      }
    }

    return this.scriptTag;
  }

  lookupsForFeatures(userFeatures = [], exclude) {
    let cacheable = !exclude;
    let cacheKey = cacheable ? userFeatures.join(',') : null;
    let cached = cacheable && this._lookupsForFeaturesCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    let lookups = [];
    for (let tag of userFeatures) {
      let feature = this.features[tag];
      if (!feature) {
        continue;
      }

      for (let lookupIndex of feature.lookupListIndexes) {
        if (exclude && exclude.indexOf(lookupIndex) !== -1) {
          continue;
        }

        lookups.push({
          feature: tag,
          index: lookupIndex,
          lookup: this.table.lookupList.get(lookupIndex),
        });
      }
    }

    lookups.sort((a, b) => a.index - b.index);
    if (cacheable) {
      this._lookupsForFeaturesCache.set(cacheKey, lookups);
    }

    return lookups;
  }

  substituteFeatureForVariations(featureIndex) {
    if (this.variationsIndex === -1) {
      return null;
    }

    let record =
      this.table.featureVariations.featureVariationRecords[
        this.variationsIndex
      ];
    let substitutions = record.featureTableSubstitution.substitutions;
    for (let substitution of substitutions) {
      if (substitution.featureIndex === featureIndex) {
        return substitution.alternateFeatureTable;
      }
    }

    return null;
  }

  findVariationsIndex(coords) {
    let variations = this.table.featureVariations;
    if (!variations) {
      return -1;
    }

    let records = variations.featureVariationRecords;
    for (let i = 0; i < records.length; i++) {
      let conditions = records[i].conditionSet.conditionTable;
      if (this.variationConditionsMatch(conditions, coords)) {
        return i;
      }
    }

    return -1;
  }

  variationConditionsMatch(conditions, coords) {
    return conditions.every((condition) => {
      let coord =
        condition.axisIndex < coords.length ? coords[condition.axisIndex] : 0;
      return (
        condition.filterRangeMinValue <= coord &&
        coord <= condition.filterRangeMaxValue
      );
    });
  }

  applyFeatures(featureTags, glyphs, advances, userFeatures) {
    this.userFeatures = userFeatures;
    let lookups = this.lookupsForFeatures(featureTags);
    this.applyLookups(lookups, glyphs, advances);
  }

  applyLookups(lookups, glyphs, positions) {
    this.glyphs = glyphs;
    this.positions = positions;
    this.glyphIterator = new GlyphIterator(glyphs);

    // Set of glyph ids currently in the run, used to skip lookups whose
    // trigger coverage none of the glyphs can match. Rebuilt lazily after
    // any pass that applied a substitution.
    let bufferIds = null;
    let bufferIdsDirty = true;

    for (let { feature, lookup } of lookups) {
      this.currentFeature = feature;

      let triggerMap = this.getTriggerMap(lookup);
      if (triggerMap) {
        if (bufferIdsDirty) {
          bufferIds = new Set();
          for (let glyph of glyphs) {
            bufferIds.add(glyph.id);
          }
          bufferIdsDirty = false;
        }

        // Skip the whole pass if no glyph in the run can trigger this lookup.
        let mayTrigger = false;
        if (bufferIds.size <= triggerMap.size) {
          for (let id of bufferIds) {
            if (triggerMap.has(id)) {
              mayTrigger = true;
              break;
            }
          }
        } else {
          for (let id of triggerMap.keys()) {
            if (bufferIds.has(id)) {
              mayTrigger = true;
              break;
            }
          }
        }

        if (!mayTrigger) {
          continue;
        }
      }

      let direction = this.isReverseLookup(lookup) ? -1 : 1;
      let startIndex = direction === -1 ? glyphs.length - 1 : 0;

      this.glyphIterator.reset(
        lookup.flags,
        startIndex,
        this.getMarkFilteringSet(lookup),
      );

      let applied = false;
      if (this.glyphIterator.simple) {
        // Fast path: no glyph is ever skipped, so stepping through the run
        // is plain indexing and the iterator only needs its index updated.
        let iterator = this.glyphIterator;
        let i = startIndex;
        while (i >= 0 && i < glyphs.length) {
          iterator.index = i;
          let glyph = glyphs[i];
          let subTables = triggerMap
            ? triggerMap.get(glyph.id)
            : lookup.subTables;
          if (subTables && feature in glyph.features) {
            for (let table of subTables) {
              if (this.applyLookup(lookup.lookupType, table)) {
                applied = true;
                break;
              }
            }
          }

          // A lookup may have moved the cursor (e.g. past glyphs it
          // inserted); continue from wherever it left it.
          i = iterator.index + direction;
        }
      } else {
        while (
          this.glyphIterator.index >= 0 &&
          this.glyphIterator.index < glyphs.length
        ) {
          let cur = this.glyphIterator.cur;
          let subTables = triggerMap
            ? triggerMap.get(cur.id)
            : lookup.subTables;
          if (subTables && feature in cur.features) {
            for (let table of subTables) {
              if (this.applyLookup(lookup.lookupType, table)) {
                applied = true;
                break;
              }
            }
          }
          this.glyphIterator.move(direction);
        }
      }

      if (applied && this.mutatesGlyphs) {
        bufferIdsDirty = true;
      }
    }
  }

  // Map each glyph that can trigger one of this lookup's subtables to the
  // subtables it may match, in lookup order. Every subtable type is gated on
  // the current glyph appearing in a coverage (the first input coverage for
  // contextual types), so glyphs outside the trigger map can never match and
  // subtables outside the glyph's list always fail immediately. Returns null
  // when the lookup's structure isn't recognized, disabling the optimization.
  getTriggerMap(lookup) {
    let cached = triggerMapCache.get(lookup);
    if (cached !== undefined) {
      return cached;
    }

    let map = null;
    let subTables = lookup.subTables;
    if (subTables) {
      map = new Map();
      for (let subtable of subTables) {
        let coverage = this.subtableTriggerCoverage(
          lookup.lookupType,
          subtable,
        );
        if (!coverage) {
          map = null;
          break;
        }

        for (let glyph of getCoverageMap(coverage).keys()) {
          let list = map.get(glyph);
          if (list) {
            list.push(subtable);
          } else {
            map.set(glyph, [subtable]);
          }
        }
      }
    }

    triggerMapCache.set(lookup, map);
    return map;
  }

  // The coverage that gates whether a subtable can match at the current
  // glyph. Implemented by subclasses for the lookup types they support;
  // returns undefined for unrecognized structures.
  subtableTriggerCoverage(lookupType, subtable) {
    return undefined;
  }

  // Return whether a subtable matched. On success, leave glyphIterator immediately
  // before the continuation position: applyLookups calls next() after the lookup.
  // Contextual lookups reset the cursor and flags before each nested lookup and
  // determine their own continuation after the matched input sequence.
  applyLookup(lookup, table) {
    throw new Error('applyLookup must be implemented by subclasses');
  }

  // Return whether a lookup is applied right-to-left
  isReverseLookup(lookup) {
    return false;
  }

  applyLookupList(lookupRecords, inputLength) {
    let options = this.glyphIterator.options;
    let markFilteringSet = this.glyphIterator.markFilteringSet;
    let glyphIndex = this.glyphIterator.index;

    // Index just past the matched input sequence, moved as the
    // lookups below insert or delete glyphs
    let end = this.glyphIterator.peekIndex(inputLength - 1) + 1;

    for (let lookupRecord of lookupRecords) {
      // Reset flags and find glyph index for this lookup record
      this.glyphIterator.reset(options, glyphIndex, markFilteringSet);
      this.glyphIterator.increment(lookupRecord.sequenceIndex);
      let index = this.glyphIterator.index;

      // Get the lookup and setup flags for subtables
      let lookup = this.table.lookupList.get(lookupRecord.lookupListIndex);
      this.glyphIterator.reset(
        lookup.flags,
        index,
        this.getMarkFilteringSet(lookup),
      );

      // Apply lookup subtables until one matches
      let length = this.glyphs.length;
      for (let table of lookup.subTables) {
        if (this.applyLookup(lookup.lookupType, table)) {
          break;
        }
      }

      // Like HarfBuzz, never move the end before the glyph this lookup applied to
      end = Math.max(end + this.glyphs.length - length, index);
    }

    // Continue after the input sequence, so this lookup is not applied
    // again to glyphs it already matched or produced
    this.glyphIterator.reset(options, end - 1, markFilteringSet);
    return true;
  }

  getMarkFilteringSet(lookup) {
    if (!lookup.flags.flags.useMarkFilteringSet) {
      return null;
    }
    let coverage =
      this.font.GDEF?.markGlyphSetsDef?.coverage?.[lookup.markFilteringSet];
    if (!coverage) {
      return null;
    }
    let cache = (this._coverageSetCache ??= new Map());
    let set = cache.get(coverage);
    if (!set) {
      set = new Set();
      if (coverage.glyphs) {
        for (let id of coverage.glyphs) set.add(id);
      } else if (coverage.rangeRecords) {
        for (let { start, end } of coverage.rangeRecords) {
          for (let id = start; id <= end; id++) set.add(id);
        }
      }
      cache.set(coverage, set);
    }
    return set;
  }

  coverageIndex(coverage, glyph) {
    if (glyph == null) {
      glyph = this.glyphIterator.cur.id;
    }

    return getCoverageMap(coverage).get(glyph) ?? -1;
  }

  match(sequenceIndex, sequence, fn, matched, reverse = false) {
    let pos = this.glyphIterator.index;
    let glyph = this.glyphIterator.increment(sequenceIndex);
    let idx = 0;
    let length = sequence.length;

    // Backtrack sequences are stored in reverse order per the OpenType
    // spec; iterate them backwards instead of copying the array.
    while (
      idx < length &&
      glyph &&
      fn(sequence[reverse ? length - 1 - idx : idx], glyph)
    ) {
      if (matched) {
        matched.push(this.glyphIterator.index);
      }

      idx++;
      glyph = this.glyphIterator.next();
    }

    this.glyphIterator.index = pos;
    if (idx < length) {
      return false;
    }

    return matched || true;
  }

  sequenceMatches(sequenceIndex, sequence, reverse = false) {
    return this.match(
      sequenceIndex,
      sequence,
      (component, glyph) => component === glyph.id,
      null,
      reverse,
    );
  }

  sequenceMatchIndices(sequenceIndex, sequence) {
    return this.match(
      sequenceIndex,
      sequence,
      (component, glyph) => {
        // If the current feature doesn't apply to this glyph,
        if (!(this.currentFeature in glyph.features)) {
          return false;
        }

        return component === glyph.id;
      },
      [],
    );
  }

  coverageSequenceMatches(sequenceIndex, sequence, reverse = false) {
    return this.match(
      sequenceIndex,
      sequence,
      (coverage, glyph) => this.coverageIndex(coverage, glyph.id) >= 0,
      null,
      reverse,
    );
  }

  getClassID(glyph, classDef) {
    switch (classDef.version) {
      case 1: // Class array
        let i = glyph - classDef.startGlyph;
        if (i >= 0 && i < classDef.classValueArray.length) {
          return classDef.classValueArray[i];
        }

        break;

      case 2:
        return getClassDefMap(classDef).get(glyph) ?? 0;
    }

    return 0;
  }

  classSequenceMatches(sequenceIndex, sequence, classDef, reverse = false) {
    return this.match(
      sequenceIndex,
      sequence,
      (classID, glyph) => classID === this.getClassID(glyph.id, classDef),
      null,
      reverse,
    );
  }

  applyContext(table) {
    let index, set;
    switch (table.version) {
      case 1:
        index = this.coverageIndex(table.coverage);
        if (index === -1) {
          return false;
        }

        set = table.ruleSets[index];
        for (let rule of set) {
          if (this.sequenceMatches(1, rule.input)) {
            return this.applyLookupList(rule.lookupRecords, rule.glyphCount);
          }
        }

        break;

      case 2:
        if (this.coverageIndex(table.coverage) === -1) {
          return false;
        }

        index = this.getClassID(this.glyphIterator.cur.id, table.classDef);
        if (index === -1) {
          return false;
        }

        set = table.classSet[index];
        for (let rule of set) {
          if (this.classSequenceMatches(1, rule.classes, table.classDef)) {
            return this.applyLookupList(rule.lookupRecords, rule.glyphCount);
          }
        }

        break;

      case 3:
        if (this.coverageSequenceMatches(0, table.coverages)) {
          return this.applyLookupList(table.lookupRecords, table.glyphCount);
        }

        break;
    }

    return false;
  }

  applyChainingContext(table) {
    let index;
    switch (table.version) {
      case 1:
        index = this.coverageIndex(table.coverage);
        if (index === -1) {
          return false;
        }

        let set = table.chainRuleSets[index];
        for (let rule of set) {
          // Backtrack is stored in reverse order per OpenType spec, so
          // match it backwards from the start position.
          if (
            this.sequenceMatches(
              -rule.backtrack.length,
              rule.backtrack,
              true,
            ) &&
            this.sequenceMatches(1, rule.input) &&
            this.sequenceMatches(1 + rule.input.length, rule.lookahead)
          ) {
            return this.applyLookupList(
              rule.lookupRecords,
              rule.inputGlyphCount,
            );
          }
        }

        break;

      case 2:
        if (this.coverageIndex(table.coverage) === -1) {
          return false;
        }

        index = this.getClassID(this.glyphIterator.cur.id, table.inputClassDef);
        let rules = table.chainClassSet[index];
        if (!rules) {
          return false;
        }

        for (let rule of rules) {
          // Backtrack is stored in reverse order per OpenType spec.
          if (
            this.classSequenceMatches(
              -rule.backtrack.length,
              rule.backtrack,
              table.backtrackClassDef,
              true,
            ) &&
            this.classSequenceMatches(1, rule.input, table.inputClassDef) &&
            this.classSequenceMatches(
              1 + rule.input.length,
              rule.lookahead,
              table.lookaheadClassDef,
            )
          ) {
            return this.applyLookupList(
              rule.lookupRecords,
              rule.inputGlyphCount,
            );
          }
        }

        break;

      case 3:
        // Backtrack is stored in reverse order per OpenType spec.
        if (
          this.coverageSequenceMatches(
            -table.backtrackGlyphCount,
            table.backtrackCoverage,
            true,
          ) &&
          this.coverageSequenceMatches(0, table.inputCoverage) &&
          this.coverageSequenceMatches(
            table.inputGlyphCount,
            table.lookaheadCoverage,
          )
        ) {
          return this.applyLookupList(
            table.lookupRecords,
            table.inputGlyphCount,
          );
        }

        break;
    }

    return false;
  }
}
