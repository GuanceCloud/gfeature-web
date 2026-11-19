const encoder = new TextEncoder();

export function utf8(value: string): Uint8Array {
  return encoder.encode(value);
}

export function utf8Length(value: string): number {
  return encoder.encode(value).byteLength;
}

export function hex(bytes: Uint8Array): string {
  return [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('');
}

export function decodeHex(value: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2})+$/.test(value)) throw new Error('value is not valid lowercase hexadecimal');
  const result = new Uint8Array(value.length / 2);
  for (let index = 0; index < result.length; index++) result[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  return result;
}

export function decodeBase64(value: string): Uint8Array {
  let decoded: string;
  try { decoded = atob(value); }
  catch (error) { throw new Error('value is not valid base64', { cause: error }); }
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
}

export function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  let different = left.byteLength ^ right.byteLength;
  const length = Math.max(left.byteLength, right.byteLength);
  for (let index = 0; index < length; index++) {
    different |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return different === 0;
}
