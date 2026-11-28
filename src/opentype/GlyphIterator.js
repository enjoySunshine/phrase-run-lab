export default class GlyphIterator {
  constructor(glyphs, options) {
    this.glyphs = glyphs;
    this.reset(options);
  }

  reset(options = {}, index = 0, markFilteringSet = null) {
    this.options = options;
    this.flags = options.flags || {};
    this.markAttachmentType = options.markAttachmentType || 0;
    this.markFilteringSet = markFilteringSet;
    this.index = index;
    // When no ignore flags, mark attachment type, or mark filtering set are
    // in effect, no glyph is ever skipped, so movement is plain indexing.
    this.simple =
      !this.flags.ignoreMarks &&
      !this.flags.ignoreBaseGlyphs &&
      !this.flags.ignoreLigatures &&
      !this.flags.useMarkFilteringSet &&
      !this.markAttachmentType;
  }

  get cur() {
    return this.glyphs[this.index] || null;
  }

  shouldIgnore(glyph) {
    if (this.simple) {
      return false;
    }

    // useMarkFilteringSet (lookup flag 0x10) overrides ignoreMarks and
    // markAttachmentType for marks: a mark is considered only if it is in
    // the filtering set, otherwise it is skipped.
    if (this.flags.useMarkFilteringSet && glyph.isMark) {
      return !this.markFilteringSet?.has(glyph.id);
    }
    return (
      (this.flags.ignoreMarks && glyph.isMark) ||
      (this.flags.ignoreBaseGlyphs && glyph.isBase) ||
      (this.flags.ignoreLigatures && glyph.isLigature) ||
      (this.markAttachmentType &&
        glyph.isMark &&
        glyph.markAttachmentType !== this.markAttachmentType)
    );
  }

  move(dir) {
    this.index += dir;
    if (this.simple) {
      if (0 > this.index || this.index >= this.glyphs.length) {
        return null;
      }

      return this.glyphs[this.index];
    }

    while (
      0 <= this.index &&
      this.index < this.glyphs.length &&
      this.shouldIgnore(this.glyphs[this.index])
    ) {
      this.index += dir;
    }

    if (0 > this.index || this.index >= this.glyphs.length) {
      return null;
    }

    return this.glyphs[this.index];
  }

  next() {
    return this.move(+1);
  }

  prev() {
    return this.move(-1);
  }

  peek(count = 1) {
    let idx = this.index;
    let res = this.increment(count);
    this.index = idx;
    return res;
  }

  peekIndex(count = 1) {
    let idx = this.index;
    this.increment(count);
    let res = this.index;
    this.index = idx;
    return res;
  }

  increment(count = 1) {
    let dir = count < 0 ? -1 : 1;
    count = Math.abs(count);
    while (count--) {
      this.move(dir);
    }

    return this.glyphs[this.index];
  }
}
