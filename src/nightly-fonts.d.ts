declare module "@foliojs-fork/fontkit" {
  const fontkit: { create: (buffer: Uint8Array) => unknown };
  export default fontkit;
}
