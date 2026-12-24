declare module 'libheif-js/libheif-wasm/libheif-bundle.mjs' {
  interface HeifImage {
    is_primary(): boolean;
    get_width(): number;
    get_height(): number;
    display(target: ImageData, done: (result: ImageData | null) => void): void;
  }
  export default function load(): Promise<{ HeifDecoder: new () => { decode(data: Uint8Array): HeifImage[] } }>;
}
