/**
 * Seed data for the two tables that ship empty.
 *
 * `prompt_guides` keys must match src/lib/prompt-guides.js:
 *   "<modality>/<family>/<tab>"  (the resolver only injects a guide it can
 *   resolve to one of these keys, and a wrong guide is worse than none).
 *
 * `lora_library` seeds are deliberately conservative: repo metadata only, no
 * invented weight filenames. Resolve a repo in the LoRA dialog (or import the
 * legacy `lora-studio-models` / `genai-dashboard` dump) to attach real files.
 */

const guide = (o) => ({
  guide_key: o.key,
  group_id: o.group,
  model_family: o.family,
  model_label: o.label,
  version_label: o.version,
  tab_index: o.tab,
  modality: o.modality,
  title: o.title,
  source_file: 'seed',
  pairs: null,
  principle_md: o.principle || '',
  structure_md: o.structure || '',
  enhancer_md: o.enhancer,
  summary_md: o.summary || '',
  syntax_json: '{}',
  length_json: '{}',
  include_json: '[]',
  avoid_json: '[]',
  settings_json: '{}',
  mistakes_json: '[]',
  sources_json: '[]',
});

export const GUIDE_SEEDS = [
  guide({
    key: 'image/flux/0', group: 'image', family: 'flux', label: 'FLUX.1', version: 'FLUX.1 (dev/pro/schnell)', tab: 0, modality: 'image',
    title: 'FLUX.1 prompting',
    principle: 'FLUX.1 reads natural-language sentences, not comma-separated keyword soup. Describe the frame as a photographer would, then let the model resolve the details.',
    structure: 'Subject and its defining attributes → action or pose → composition and framing → lens and camera position → lighting direction and quality → colour palette → medium or style → fine detail.',
    enhancer: 'FLUX.1 guide: write one flowing paragraph (roughly 40-120 words). Name the subject, its materials and its state, then the camera (shot size, angle, focal length), then lighting (direction, quality, colour temperature), then the medium/style. Do not use quality boosters ("masterpiece, 8k, best quality") — they add noise. Keep negative phrasing out: say what is in the frame, not what is missing. Aspect ratio and resolution are parameters, not prompt words.',
    summary: 'Natural-language sentences; subject → camera → lighting → style; no keyword soup, no quality boosters.',
  }),
  guide({
    key: 'image/flux/1', group: 'image', family: 'flux', label: 'FLUX.2 klein', version: 'FLUX.2 klein', tab: 1, modality: 'image',
    title: 'FLUX.2 klein prompting',
    principle: 'FLUX.2 klein follows multi-sentence instructions closely and keeps typography legible; it rewards explicit, ordered description over adjective stacks.',
    structure: 'What is in the frame (in reading order) → spatial relationships → camera and lens → light → colour → texture and material detail → any text that must appear verbatim.',
    enhancer: 'FLUX.2 klein guide: 60-150 words, two or three sentences, front-loaded with the subject. State spatial relationships explicitly ("left of", "behind", "in the foreground"). If text must appear in the image, quote it exactly and say where it sits. Avoid "photorealistic, ultra detailed, 8k" boilerplate and avoid negations.',
    summary: 'Instruction-following; explicit spatial order; quoted in-image text; no boilerplate.',
  }),
  guide({
    key: 'image/sdxl/0', group: 'image', family: 'sdxl', label: 'SDXL', version: 'SDXL 1.0', tab: 0, modality: 'image',
    title: 'SDXL prompting',
    principle: 'SDXL is a tag-friendly model: a short natural-language sentence plus a handful of concrete tags beats a long paragraph.',
    structure: 'One sentence of subject and action, then comma-separated tags for medium, style, lighting, camera and detail.',
    enhancer: 'SDXL guide: lead with a plain sentence naming the subject, then 6-12 concrete tags (medium, artist or style, lighting, lens, colour, texture). Keep the whole prompt under ~75 tokens; SDXL truncates at 77 and the tail is lost. Put the most important tags first. Avoid abstract tags ("beautiful", "epic") and avoid negations inside the positive prompt.',
    summary: 'Sentence + concrete tags; most important first; keep under the 77-token clip.',
  }),
  guide({
    key: 'image/qwen-image/0', group: 'image', family: 'qwen-image', label: 'Qwen-Image', version: 'Qwen-Image', tab: 0, modality: 'image',
    title: 'Qwen-Image prompting',
    principle: 'Qwen-Image is trained for dense, literal description and for rendering text; it handles long prompts better than most diffusion models.',
    structure: 'Scene → subject detail → spatial layout → camera → lighting → colour → style, in full sentences.',
    enhancer: 'Qwen-Image guide: write full sentences and be literal — name objects, materials, counts and positions. 80-200 words is fine. When text must appear in the image, write it in quotes and describe its placement and size. Avoid stylised keyword lists; they read as noise here.',
    summary: 'Literal, dense sentences; counts and positions named; quoted in-image text.',
  }),
  guide({
    key: 'image/qwen-image/1', group: 'image', family: 'qwen-image', label: 'Qwen-Image 3', version: 'Qwen-Image 3', tab: 1, modality: 'image',
    title: 'Qwen-Image 3 prompting',
    principle: 'Qwen-Image 3 keeps the literal, long-form behaviour of the family and improves multi-subject layout; describe each subject separately, then the relation between them.',
    structure: 'Subject A (attributes) → Subject B (attributes) → relation and positions → camera → light → palette → style.',
    enhancer: 'Qwen-Image 3 guide: describe each subject in its own clause, then state how they relate in space. Long prompts are fine; keep the order stable and avoid repeating attributes. Quote any text that must render, and give it a position.',
    summary: 'Per-subject clauses plus explicit relations; long prompts welcome.',
  }),
  guide({
    key: 'image/z-image/0', group: 'image', family: 'z-image', label: 'Z-Image', version: 'Z-Image', tab: 0, modality: 'image',
    title: 'Z-Image prompting',
    principle: 'Z-Image is tuned for photoreal stills: concrete photographic vocabulary (lens, light, moment) beats adjectives.',
    structure: 'Subject and moment → shot size and angle → lens → light → colour grade → film or sensor character.',
    enhancer: 'Z-Image guide: write 40-110 words as a photographer describing a frame that exists. Name the shot size, the lens (e.g. 35mm, 85mm), the light (source, direction, softness) and one material detail that sells the image. Skip quality boosters and skip negations.',
    summary: 'Photographic vocabulary; one decisive detail; no boosters.',
  }),
  guide({
    key: 'video/wan/1', group: 'video', family: 'wan', label: 'Wan 2.2', version: 'Wan 2.2', tab: 1, modality: 'video',
    title: 'Wan 2.2 prompting',
    principle: 'Wan reads a short, ordered description of what happens; the camera move is a separate clause.',
    structure: 'Shot size and subject → the single main action → camera movement → lighting and atmosphere → (optional) one timestamped beat.',
    enhancer: 'Wan 2.2 guide: keep it short — 30-90 words. One subject, one main action, one camera move (dolly, pan, orbit, static). Add lighting and atmosphere in a final clause. Do not write a shot list; if you need two beats, use at most two [0s-3s] style timestamps. Aspect ratio and duration are parameters, not prompt words.',
    summary: 'Short, ordered, one action + one camera move; no shot lists.',
  }),
  guide({
    key: 'video/wan/2', group: 'video', family: 'wan', label: 'Wan 2.5', version: 'Wan 2.5', tab: 2, modality: 'video',
    title: 'Wan 2.5 prompting',
    principle: 'Wan 2.5 adds audio: describe the sound as well as the picture, and keep the visual clause first.',
    structure: 'Subject and action → camera → light and palette → sound cues and dialogue in a final clause.',
    enhancer: 'Wan 2.5 guide: 40-110 words. Visual description first (subject, action, camera, light), then audio cues: ambience, one or two effects, and any dialogue in quotes. Keep one main action; add at most two timestamped beats.',
    summary: 'Visual clause then audio cues; dialogue in quotes; one main action.',
  }),
  guide({
    key: 'video/seedance/0', group: 'video', family: 'seedance', label: 'Seedance', version: 'Seedance 1.x', tab: 0, modality: 'video',
    title: 'Seedance prompting',
    principle: 'Seedance is trained on screenplay-style prompts: shot type, subject, action, then temporal and lighting cues.',
    structure: '[Shot Type] + [Subject] + [Action] + temporal transitions + [Lighting] + [Audio cues].',
    enhancer: 'Seedance guide: use the screenplay form — [Shot Type] + [Subject] + [Action] + temporal transition + [Lighting] + [Audio cues]. Reference supplied images as @image1..@image9. Keep one continuous action per shot and let the transition phrase carry the time. Duration and aspect ratio are parameters.',
    summary: 'Screenplay form; @image references; one action per shot.',
  }),
  guide({
    key: 'video/seedance/1', group: 'video', family: 'seedance', label: 'Seedance 2.5', version: 'Seedance 2.5', tab: 1, modality: 'video',
    title: 'Seedance 2.5 prompting',
    principle: 'Seedance 2.5 keeps the screenplay form and rewards explicit audio direction and multi-shot timing inside one prompt.',
    structure: '[Shot Type] + [Subject] + [Action] + [0s-3s] beat + [3s-6s] beat + [Lighting] + [Audio cues].',
    enhancer: 'Seedance 2.5 guide: screenplay form with at most two or three timestamped beats. Name the sound for each beat (ambience, effect, dialogue in quotes). Reference images as @image1..@image9 when omni_reference is used. Keep each beat a single action.',
    summary: 'Screenplay form with timestamped beats and per-beat audio.',
  }),
  guide({
    key: 'video/kling/0', group: 'video', family: 'kling', label: 'Kling', version: 'Kling 1.x/2.x', tab: 0, modality: 'video',
    title: 'Kling prompting',
    principle: 'Kling prefers concise natural language plus a named camera move; long prose dilutes the motion.',
    structure: 'Subject and action → camera movement (dolly, pan, orbital, chase) → lighting and mood.',
    enhancer: 'Kling guide: 25-70 words, present tense. One subject, one action, one named camera move using videographer terms (dolly out, orbit, push in, handheld). Finish with lighting and mood. No timestamps, no shot lists, no quality boosters.',
    summary: 'Concise present tense; named camera move; no timestamps.',
  }),
  guide({
    key: 'video/kling/1', group: 'video', family: 'kling', label: 'Kling 3', version: 'Kling 3', tab: 1, modality: 'video',
    title: 'Kling 3 prompting',
    principle: 'Kling 3 keeps the concise style and improves multi-shot continuity; keep the camera language explicit per shot.',
    structure: 'Shot 1 (subject, action, camera) → transition → Shot 2 (subject, action, camera) → lighting and mood.',
    enhancer: 'Kling 3 guide: up to two shots in 40-100 words, each with its own named camera move, joined by an explicit transition. Present tense, concrete nouns, no quality boosters.',
    summary: 'Up to two shots, each with its own camera move and an explicit transition.',
  }),
  guide({
    key: 'video/ltx/0', group: 'video', family: 'ltx', label: 'LTX', version: 'LTX-Video', tab: 0, modality: 'video',
    title: 'LTX prompting',
    principle: 'LTX is trained on caption-style descriptions of real footage: what is seen, in order, with the camera behaviour attached to the subject.',
    structure: 'Scene and subject → action over time → camera behaviour → light and colour.',
    enhancer: 'LTX guide: write a caption for real footage, 40-120 words, chronological. Describe what changes over the clip, then the camera behaviour, then light and colour. Avoid stylistic adjectives the footage would not show.',
    summary: 'Chronological footage caption; camera behaviour tied to the subject.',
  }),
  guide({
    key: 'video/veo/0', group: 'video', family: 'veo', label: 'Veo', version: 'Veo 1/2', tab: 0, modality: 'video',
    title: 'Veo prompting',
    principle: 'Veo follows cinematic direction well: name the shot, the lens, the move and the sound in one paragraph.',
    structure: 'Shot type and subject → action → camera and lens → light → sound.',
    enhancer: 'Veo guide: 40-120 words in one paragraph. Name the shot type, the subject and its action, the camera move and lens, the light, and (when audio is enabled) the sound. Present tense, no booster adjectives.',
    summary: 'One cinematic paragraph: shot, subject, camera, light, sound.',
  }),
];

/**
 * Central LoRA library seeds. Repo metadata only: the weight filename is not
 * guessed, so `file`/`file_url` stay empty until the operator resolves the repo
 * (LoRA dialog → Resolve) or imports the legacy library dump.
 */
export const LORA_SEEDS = [
  {
    id: 'ostris/ikea-instructions-lora',
    name: 'IKEA Instructions (FLUX.1-dev LoRA)',
    source: 'hf',
    repo: 'ostris/ikea-instructions-lora',
    repo_url: 'https://huggingface.co/ostris/ikea-instructions-lora',
    file: '',
    file_url: '',
    base_model: 'black-forest-labs/FLUX.1-dev',
    base_family: 'flux',
    pipeline: 'text-to-image',
    triggers_json: '[]',
    nsfw: 0,
    group_name: 'style',
    note: 'Seed entry — resolve the repo in the LoRA dialog to attach a weight file, or replace it from the legacy lora-studio dump.',
    suggested_target: '',
    muapi_model: '',
    replicate_model: '',
    wavespeed_model: '',
  },
  {
    id: 'multimodalart/flux-tarot-v1',
    name: 'FLUX Tarot v1',
    source: 'hf',
    repo: 'multimodalart/flux-tarot-v1',
    repo_url: 'https://huggingface.co/multimodalart/flux-tarot-v1',
    file: '',
    file_url: '',
    base_model: 'black-forest-labs/FLUX.1-dev',
    base_family: 'flux',
    pipeline: 'text-to-image',
    triggers_json: '[]',
    nsfw: 0,
    group_name: 'style',
    note: 'Seed entry — resolve the repo in the LoRA dialog to attach a weight file, or replace it from the legacy lora-studio dump.',
    suggested_target: '',
    muapi_model: '',
    replicate_model: '',
    wavespeed_model: '',
  },
];
