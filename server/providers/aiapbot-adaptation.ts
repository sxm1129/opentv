import { AIAPBOT_DEFAULT_VIDEO_REVIEW_MODEL, defaultAiapbotTextModel, defaultAiapbotVisionTextModel } from '../../shared/aiapbot-models.ts';
import { maasOnlyUnsupportedCapabilityMessage } from '../../shared/maas-mode.ts';
import { isModelAvailable } from '../../shared/model-capabilities.ts';
import type { ModelDescriptor, ProviderConfig } from '../../shared/types.ts';
import { READER } from '../remake/episode-video.ts';
import type { CloudProviderHooks } from '../cloud-contracts.ts';
import type { ChatMessage } from './atlascloud.ts';
import { estimateMaxInputTokens, withCloudBilling } from './cloud-billing.ts';
import { MissingProviderCredentialsError } from './errors.ts';
import {
  generateOpenDesignText,
  getAccountStatus as getOpenDesignAccountStatus,
  type GetAccountStatusOptions,
  type OpenDesignChatMessage,
} from './opendesign.ts';

export type AdaptationTextOptions = Pick<
  Parameters<typeof generateOpenDesignText>[0],
  'model' | 'messages' | 'temperature' | 'maxTokens' | 'signal'
>;

export type AdaptationTextResult = Awaited<ReturnType<typeof generateOpenDesignText>> & {
  modelId?: string;
  providerId?: string;
};

export function adaptationMessagesHaveMedia(messages: readonly OpenDesignChatMessage[]): boolean {
  return messages.some((msg) =>
    Array.isArray(msg.content) && msg.content.some((part) => part.type === 'image_url' || part.type === 'video_url'),
  );
}

export function adaptationMessagesHaveVideo(messages: readonly OpenDesignChatMessage[]): boolean {
  return messages.some((msg) =>
    Array.isArray(msg.content) && msg.content.some((part) =>
      part.type === 'video_url'
      || (part.type === 'image_url' && /^data:video\//i.test(part.image_url?.url ?? ''))),
  );
}

function normalizeAiapbotAdaptationMessages(messages: readonly OpenDesignChatMessage[]): OpenDesignChatMessage[] {
  return messages.map((msg) => {
    if (!Array.isArray(msg.content)) return msg;
    return {
      ...msg,
      content: msg.content.map((part) => {
        if (part.type === 'image_url' && part.image_url?.url && /^data:video\//i.test(part.image_url.url)) {
          return { type: 'video_url' as const, video_url: { url: part.image_url.url } };
        }
        return part;
      }),
    };
  });
}

function readyAiapbot(providers: readonly ProviderConfig[]): ProviderConfig | undefined {
  return providers.find((p) => p.kind === 'aiapbot' && p.enabled && Boolean(p.apiKey?.trim()));
}

export async function runAdaptationText(input: {
  opts: AdaptationTextOptions;
  providers: readonly ProviderConfig[];
  scope: GetAccountStatusOptions;
  listAiapbotText: (provider: ProviderConfig, signal?: AbortSignal) => Promise<ModelDescriptor[]>;
  unavailable: (modelId: string, message: string) => Error;
  maasOnly?: boolean;
  cloudHooks?: CloudProviderHooks;
}): Promise<AdaptationTextResult> {
  const { opts, providers, scope, listAiapbotText, unavailable, maasOnly, cloudHooks } = input;
  const aiapbot = readyAiapbot(providers);
  const odEnabled = !maasOnly && providers.some((p) => p.enabled && p.kind === 'opendesign-account');
  const requested = opts.model.trim();
  const explicitAiapbot = /^lf\//i.test(requested);
  const hasVideo = adaptationMessagesHaveVideo(opts.messages);
  const openDesignVideoOnly = !explicitAiapbot && (requested === READER || hasVideo);

  if (maasOnly) {
    if (hasVideo && !explicitAiapbot) {
      throw unavailable('aiapbot', maasOnlyUnsupportedCapabilityMessage('video-review'));
    }
    if (!explicitAiapbot && requested === READER) {
      throw unavailable('aiapbot', maasOnlyUnsupportedCapabilityMessage('video-review'));
    }
    if (!aiapbot) {
      throw new MissingProviderCredentialsError('Aiapbot API key is missing. Add it in Settings.');
    }
  }

  let useAiapbot = Boolean(maasOnly) || explicitAiapbot;
  if (!useAiapbot && !openDesignVideoOnly) {
    if (odEnabled) {
      if (aiapbot) {
        try {
          const account = await getOpenDesignAccountStatus(false, scope);
          if (!account.signedIn && !account.error) useAiapbot = true;
        } catch {
          // fail-open: stay on OpenDesign path when account status probe fails instead of diverting to Aiapbot.
        }
      }
    } else if (aiapbot) {
      useAiapbot = true;
    } else {
      throw new Error('Enable OpenDesign or configure an Aiapbot API key in Settings.');
    }
  }

  if (!useAiapbot) {
    if (!odEnabled) throw new Error('Enable OpenDesign or configure an Aiapbot API key in Settings.');
    return generateOpenDesignText({ ...opts, ...scope });
  }

  if (!aiapbot) {
    throw new MissingProviderCredentialsError('Aiapbot API key is missing. Add it in Settings.');
  }

  const catalog = await listAiapbotText(aiapbot, opts.signal);
  let chosen: ModelDescriptor | undefined;
  if (explicitAiapbot) {
    chosen = catalog.find((m) => m.id.toLowerCase() === requested.toLowerCase() && m.modality === 'text' && isModelAvailable(m));
    if (!chosen) {
      throw unavailable(requested, `Aiapbot catalog does not list text model ${requested}.`);
    }
    if (hasVideo && !chosen.categories.includes('VIDEO')) {
      throw unavailable(requested, `Aiapbot model ${chosen.id} does not declare video input support.`);
    }
  } else {
    chosen = adaptationMessagesHaveMedia(opts.messages)
      ? defaultAiapbotVisionTextModel(catalog, isModelAvailable)
      : defaultAiapbotTextModel(catalog, isModelAvailable);
    if (!chosen) {
      throw unavailable('aiapbot', 'Aiapbot catalog has no available text models.');
    }
  }

  const { runAiapbotText } = await import('./aiapbot.ts');
  const normalizedMessages = hasVideo ? normalizeAiapbotAdaptationMessages(opts.messages) : opts.messages;
  const result = await withCloudBilling(
    cloudHooks,
    {
      modality: 'text',
      modelId: chosen.id,
      providerId: aiapbot.id,
      maxInputTokens: estimateMaxInputTokens(normalizedMessages),
      maxOutputTokens: opts.maxTokens,
    },
    ({ upstreamIdempotencyKey, markDispatched }) => runAiapbotText(
      {
        model: chosen.id,
        messages: normalizedMessages as unknown as ChatMessage[],
        temperature: opts.temperature,
        maxTokens: opts.maxTokens,
        signal: opts.signal,
        idempotencyKey: upstreamIdempotencyKey,
        beforeDispatch: markDispatched,
      },
      chosen.id,
      aiapbot,
    ),
    (r) => ({ metadata: r.usage ? { usage: r.usage } : undefined }),
  );
  return {
    content: result.content,
    toolCalls: result.toolCalls,
    finishReason: result.finishReason,
    usage: result.usage,
    modelId: chosen.id,
    providerId: aiapbot.id,
  };
}

export async function reviewAiapbotVideo(input: {
  system: string; prompt: string; video: string; signal: AbortSignal; checkAccount?: () => Promise<void>;
  listModels: () => Promise<ModelDescriptor[]>;
  generate: (req: AdaptationTextOptions) => Promise<AdaptationTextResult>;
}): Promise<string> {
  const models = await input.listModels();
  input.signal.throwIfAborted();
  if (!models.some((m) => m.id === AIAPBOT_DEFAULT_VIDEO_REVIEW_MODEL && isModelAvailable(m) && m.categories.includes('VIDEO'))) return '';
  await input.checkAccount?.();
  input.signal.throwIfAborted();
  const result = await input.generate({
    model: AIAPBOT_DEFAULT_VIDEO_REVIEW_MODEL, signal: input.signal, temperature: 0.1, maxTokens: 8192,
    messages: [
      { role: 'system', content: input.system },
      { role: 'user', content: [{ type: 'text', text: input.prompt }, { type: 'video_url', video_url: { url: input.video } }] },
    ],
  });
  input.signal.throwIfAborted();
  return result.finishReason === 'length' ? '' : result.content?.trim() ?? '';
}

export async function reviewAiapbotFrames(input: {
  system: string;
  prompt: string;
  images: string[];
  signal: AbortSignal;
  providers: readonly ProviderConfig[];
  listAiapbotText: (provider: ProviderConfig, signal?: AbortSignal) => Promise<ModelDescriptor[]>;
  cloudHooks?: CloudProviderHooks;
}): Promise<string> {
  const aiapbot = readyAiapbot(input.providers);
  if (!aiapbot) return '';
  const catalog = await input.listAiapbotText(aiapbot, input.signal);
  const vision = catalog.find((m) => m.modality === 'text' && m.providerKind === 'aiapbot' && isModelAvailable(m) && m.categories.includes('VISION'));
  if (!vision) return '';
  input.signal.throwIfAborted();
  const { runAiapbotText } = await import('./aiapbot.ts');
  const messages: OpenDesignChatMessage[] = [
    { role: 'system', content: input.system },
    {
      role: 'user',
      content: [
        { type: 'text', text: input.prompt },
        ...input.images.map((url) => ({ type: 'image_url' as const, image_url: { url } })),
      ],
    },
  ];
  const result = await withCloudBilling(
    input.cloudHooks,
    {
      modality: 'text',
      modelId: vision.id,
      providerId: aiapbot.id,
      maxInputTokens: estimateMaxInputTokens(messages),
      maxOutputTokens: 2500,
    },
    ({ upstreamIdempotencyKey, markDispatched }) => runAiapbotText(
      {
        model: vision.id,
        messages: messages as unknown as ChatMessage[],
        temperature: 0.1,
        maxTokens: 2500,
        responseFormat: { type: 'json_object' },
        signal: input.signal,
        idempotencyKey: upstreamIdempotencyKey,
        beforeDispatch: markDispatched,
      },
      vision.id,
      aiapbot,
    ),
    (r) => ({ metadata: r.usage ? { usage: r.usage } : undefined }),
  );
  return result.content ?? '';
}
