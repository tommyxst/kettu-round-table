/// <reference types="@kettuai/plugin-api" />

// Kettu 0.1.102+ supports `custom` views at runtime and in official docs;
// local type helper for UI page global `kettu`.
declare global {
  interface Window {
    kettu?: import('@kettuai/plugin-api').KettuPage
  }
}

declare module '@kettuai/plugin-api' {
  interface KettuSettings {
    workspaceRoot: string
  }
}

export {}
