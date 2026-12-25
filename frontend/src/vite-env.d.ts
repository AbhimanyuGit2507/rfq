/// <reference types="vite/client" />

declare module '*.yaml' {
  const pack: import('@cd/vertical-packs/rules').VerticalPackSpec;
  export default pack;
}
