/** Error types shared by parser and analyzer. */

export class MidiError extends Error {
  /**
   * @param {string} code stable machine code, e.g. E_HEADER
   * @param {string} message human-readable (Chinese) message
   */
  constructor(code, message) {
    super(message);
    this.name = 'MidiError';
    this.code = code;
  }
}

export class ArgError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ArgError';
    this.code = 'E_ARGS';
  }
}
