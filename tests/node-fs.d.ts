/** Minimal typing for reading binary test fixtures (the project doesn't include Node's types). */
declare module 'node:fs' {
  const fs: { readFileSync(path: string | URL): Uint8Array };
  export default fs;
}
