const H3_IMAGE_MODEL = /^lf\/minimax-h3-image(?:-pro|-highspeed)?$/i;

export const H3_PIXEL_SIZES: Readonly<Record<'2K' | '4K', Readonly<Record<string, string>>>> = {
  '2K': {
    '1:1': '2048x2048', '9:16': '1536x2720', '16:9': '2720x1536',
    '3:4': '1760x2368', '4:3': '2368x1760',
  },
  '4K': {
    '1:1': '4096x4096', '9:16': '3072x5472', '16:9': '5472x3072',
    '3:4': '3552x4736', '4:3': '4736x3552',
  },
};

export const MODEL_PIXEL_SIZES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'lf/doubao-seedream-5.0-pro': { '1:1': '2048x2048', '9:16': '1440x2560', '16:9': '2560x1440' },
  'lf/doubao-seedream-5.0-flash': { '1:1': '2048x2048', '9:16': '1440x2560', '16:9': '2560x1440' },
  'lf/doubao-seedream-5.5': { '9:16': '1440x2560', '16:9': '2560x1440' },
  'lf/gpt-image-2.6-flare': { '1:1': '1024x1024', '9:16': '864x1536', '16:9': '1536x864' },
  'lf/gpt-image-2.5-flare': { '9:16': '1008x1792', '16:9': '1792x1008' },
  'lf/gpt-image-2.5-sunburst': { '9:16': '1008x1792', '16:9': '1792x1008' },
  'lf/gpt-image-2.6-sunburst': { '9:16': '864x1536', '16:9': '1536x864' },
  'lf/gemini-nano-banana-3': { '1:1': '1024x1024', '9:16': '756x1344', '16:9': '1344x756' },
  'lf/gemini-nano-banana-2.1': { '9:16': '768x1376', '16:9': '1376x768' },
  'lf/gemini-3-pro-image': { '9:16': '768x1376', '16:9': '1376x768' },
  'lf/gemini-3.1-flash-image': { '9:16': '768x1376', '16:9': '1376x768' },
  'lf/gemini-3.1-flash-lite-image': { '9:16': '768x1376', '16:9': '1376x768' },
};

export function normalizeAiapbotImageModelId(modelId: string): string {
  return modelId.trim().toLowerCase();
}

export function isAiapbotH3ImageModel(modelId: string): boolean {
  return H3_IMAGE_MODEL.test(normalizeAiapbotImageModelId(modelId));
}

export function aiapbotH3ImageAspectRatios(): string[] {
  return ['auto', '9:16', '16:9', '1:1', '3:4', '4:3'];
}

export function mappedAiapbotImagePixelSizes(modelId: string): Readonly<Record<string, string>> | undefined {
  return MODEL_PIXEL_SIZES[normalizeAiapbotImageModelId(modelId)];
}

export function aiapbotUndeclaredImageAspectRatios(modelId: string): string[] | undefined {
  if (isAiapbotH3ImageModel(modelId)) return aiapbotH3ImageAspectRatios();
  const sizes = mappedAiapbotImagePixelSizes(modelId);
  return sizes ? ['auto', ...['9:16', '16:9', '1:1', '3:4', '4:3'].filter((ratio) => sizes[ratio])] : undefined;
}
