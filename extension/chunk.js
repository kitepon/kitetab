// Native Messaging framing above the size limit: a message goes as {p:[id, seq, last], d} parts.
const bytes = (text) => new TextEncoder().encode(text).length;
let next = 0;

export function frames(message, limit) {
  const text = JSON.stringify(message);
  // A UTF-16 unit is at most 3 bytes, so a short text needs no measuring.
  if (text.length * 3 < limit || bytes(text) < limit) return [message];
  const id = ++next;
  const parts = [];
  for (let at = 0; at < text.length;) {
    let size = Math.floor(limit * 0.7);
    let part;
    for (;;) {
      let end = Math.min(text.length, at + size);
      const last = text.charCodeAt(end - 1);
      if (end < text.length && last >= 0xd800 && last < 0xdc00) end--; // never split a surrogate pair
      part = { p: [id, parts.length, end === text.length], d: text.slice(at, end) };
      // Escaping inflates the text again (quotes, control characters): measure the frame as sent.
      if (bytes(JSON.stringify(part)) < limit) { at = end; break; }
      size = Math.floor(size / 2);
    }
    parts.push(part);
  }
  return parts;
}

export function joiner() {
  const held = new Map();
  return (frame) => {
    if (!frame?.p) return frame;
    const [id, seq, last] = frame.p;
    if (seq === 0) held.set(id, []);
    held.get(id)?.push(frame.d);
    if (!last || !held.has(id)) return undefined;
    const text = held.get(id).join('');
    held.delete(id);
    return JSON.parse(text);
  };
}
