/**
 * The graph sent to a table's own ComfyUI, built here and never stored there.
 *
 * That division is the whole reason the companion app can stay a generic AI
 * server: it forwards a workflow it does not read. The moment a portrait
 * pipeline lives on that machine, the machine is a piece of Lestapenna running
 * in somebody's living room, and the next application that wants to use their
 * GPU has to fork it.
 *
 * What is built here is the plainest graph that draws from words:
 * checkpoint → two text encodings → sampler → decode → save. It covers the
 * SD/SDXL family and everything shaped like it, which is what people who
 * installed ComfyUI already have. It takes **no reference images** — that needs
 * a different graph (Kontext, IPAdapter) and a model that can use it, and
 * claiming otherwise would return a portrait of a stranger with a straight face.
 */

import type { ImageQuality, ImageShape } from './image';

/**
 * Pixels per shape, in the buckets diffusion models were trained on.
 *
 * Not the OpenAI sizes: an SDXL asked for 1024×1536 drifts into duplicated
 * limbs and second heads, because it is outside the aspect buckets it saw.
 */
const COMFY_SIZE: Record<ImageShape, { width: number; height: number }> = {
    portrait: { width: 832, height: 1216 },
    landscape: { width: 1216, height: 832 },
    square: { width: 1024, height: 1024 },
};

/** More steps, more time. The scale is the same one the cloud providers price. */
const STEPS: Record<ImageQuality, number> = { low: 20, medium: 30, high: 45 };

/**
 * What a portrait must not contain.
 *
 * A negative prompt is not decoration on this family of models: without one the
 * sampler drifts towards the watermarked, low-resolution end of its training.
 */
const NEGATIVE = 'watermark, signature, text, logo, low quality, blurry, deformed hands, extra limbs';

export interface ComfyGraphParams {
    /** The checkpoint file as that machine named it, from `/models`. */
    checkpoint: string;
    prompt: string;
    shape: ImageShape;
    quality: ImageQuality;
    /** Left out to draw a new one: a fixed seed is what makes a retry reproducible. */
    seed?: number;
}

/** The node ids are local to one request; ComfyUI only needs them to agree with each other. */
export function buildComfyGraph(params: ComfyGraphParams): Record<string, unknown> {
    const { width, height } = COMFY_SIZE[params.shape];
    const seed = params.seed ?? Math.floor(Math.random() * 2 ** 48);

    return {
        '1': {
            class_type: 'CheckpointLoaderSimple',
            inputs: { ckpt_name: params.checkpoint },
        },
        '2': {
            class_type: 'CLIPTextEncode',
            inputs: { text: params.prompt, clip: ['1', 1] },
        },
        '3': {
            class_type: 'CLIPTextEncode',
            inputs: { text: NEGATIVE, clip: ['1', 1] },
        },
        '4': {
            class_type: 'EmptyLatentImage',
            inputs: { width, height, batch_size: 1 },
        },
        '5': {
            class_type: 'KSampler',
            inputs: {
                seed,
                steps: STEPS[params.quality],
                cfg: 7,
                sampler_name: 'dpmpp_2m',
                scheduler: 'karras',
                denoise: 1,
                model: ['1', 0],
                positive: ['2', 0],
                negative: ['3', 0],
                latent_image: ['4', 0],
            },
        },
        '6': {
            class_type: 'VAEDecode',
            inputs: { samples: ['5', 0], vae: ['1', 2] },
        },
        '7': {
            class_type: 'SaveImage',
            inputs: { images: ['6', 0], filename_prefix: 'lestapenna' },
        },
    };
}

/** Where the finished picture is named in a `/history` answer. */
export function firstImageOf(history: unknown, promptId: string): { filename: string; subfolder: string; type: string } | null {
    const outputs = (history as any)?.[promptId]?.outputs;
    if (!outputs || typeof outputs !== 'object') return null;
    for (const node of Object.values<any>(outputs)) {
        const image = Array.isArray(node?.images) ? node.images[0] : null;
        if (image && typeof image.filename === 'string') {
            return {
                filename: image.filename,
                subfolder: typeof image.subfolder === 'string' ? image.subfolder : '',
                type: typeof image.type === 'string' ? image.type : 'output',
            };
        }
    }
    return null;
}
