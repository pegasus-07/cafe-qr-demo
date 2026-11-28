export class ApiError extends Error {
  constructor(status, code, message, extra) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}
export const E = (status, code, message, extra) => new ApiError(status, code, message, extra);

// Pakistani mobile numbers -> +923XXXXXXXXX, or null if invalid
export function normalizePhone(input) {
  if (typeof input !== 'string') return null;
  let d = input.replace(/[\s\-()]/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  if (d.startsWith('0092')) d = d.slice(2);
  if (d.startsWith('92')) d = '0' + d.slice(2);
  if (!/^03\d{9}$/.test(d)) return null;
  return '+92' + d.slice(1);
}
