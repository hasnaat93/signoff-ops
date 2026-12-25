/**
 * The pattern a write's free-text argument must match: at least one character that is not white space and not an
 * invisible one (zero-width space and joiners, direction marks, the word joiner, the byte order mark, the Braille blank,
 * the soft hyphen and the Hangul fillers). A body of spaces, or of zero-width spaces, is not sent. The gate still shows the
 * exact arguments; this only stops a write with nothing to read.
 */
export const NON_BLANK_PATTERN = "[^\\s\\u00AD\\u115F\\u1160\\u180E\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2800\\u3164\\uFEFF\\uFFA0]";
