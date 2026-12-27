/** Docker stdout, stderr, and daemon error frames share an eight-byte header. */
export function multiplex(stream: 1 | 2 | 3, content: Buffer): Buffer {
  const frame = Buffer.allocUnsafe(8 + content.length);
  frame.writeUInt32BE(stream << 24, 0);
  frame.writeUInt32BE(content.length, 4);
  content.copy(frame, 8);
  return frame;
}
