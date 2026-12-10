/**
 * File System Access API wrapper (spec §1).
 * Targets Desktop Chrome; keeps a hidden <input type="file"> fallback so the
 * scaffolding degrades gracefully in engines without showOpenFilePicker.
 */

interface PickableFileHandle {
  getFile(): Promise<File>;
}

interface WindowWithPicker extends Window {
  showOpenFilePicker?: (options?: {
    multiple?: boolean;
    types?: Array<{ description: string; accept: Record<string, string[]> }>;
  }) => Promise<PickableFileHandle[]>;
}

const MEDIA_TYPES = [
  {
    description: 'MP4, MOV, WebM, M4A and WebP',
    accept: {
      'video/mp4': ['.mp4', '.m4v'],
      'video/quicktime': ['.mov'],
      'video/webm': ['.webm'],
      'image/webp': ['.webp'],
      'audio/mp4': ['.m4a'],
    },
  },
];

export async function pickMediaFile(): Promise<File | null> {
  const w = window as unknown as WindowWithPicker;

  if (!w.showOpenFilePicker) {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.mp4,.mov,.webm,.m4v,.m4a,.webp';
      input.addEventListener('cancel', () => resolve(null), { once: true });
      input.addEventListener('change', () => resolve(input.files?.[0] ?? null), { once: true });
      input.click();
    });
  }

  try {
    const [handle] = await w.showOpenFilePicker({ types: MEDIA_TYPES, multiple: false });
    return handle ? await handle.getFile() : null;
  } catch {
    return null; // user cancelled the picker
  }
}
