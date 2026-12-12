const crockford = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function eventId(now: number) {
  let value = BigInt(now);
  for (const byte of crypto.getRandomValues(new Uint8Array(10))) value = (value << 8n) | BigInt(byte);
  let output = '';
  for (let i = 0; i < 26; i++) {
    output = crockford[Number(value & 31n)] + output;
    value >>= 5n;
  }
  return output;
}

