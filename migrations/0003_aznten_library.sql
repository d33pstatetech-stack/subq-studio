-- Owner LoRAs from the three legacy consoles and LoRA Studio. Only published weights.
-- Keep existing user edits; verification rows below come from recorded legacy runs.
WITH weights(slug, file, base, family, pipeline, triggers, muapi, replicate, wavespeed) AS (VALUES
  ('aznten-flux.1-dev-replicate', 'aznten-flux.1-dev-replicate_Lora.safetensors', 'black-forest-labs/FLUX.1-dev', 'FLUX.1', 'text-to-image', '["aznten"]', 'flux-1-dev-style-lora-inference', 'd33pstatetech-stack/aznten-flux.1-dev-replicate', 'wavespeed-ai/flux-dev-lora'),
  ('aznten-flux-schnell-mimicpc', 'aznten-flux-schnell-mimicpc.safetensors', 'black-forest-labs/FLUX.1-schnell', 'FLUX.1', 'text-to-image', '["aznten"]', '', 'd33pstatetech-stack/aznten_replicate', 'wavespeed-ai/flux-schnell-lora'),
  ('aznten-Qwen-Image-2512-Lora-WaveSpeed-AI', 'aznten-Qwen-Image-2512-Lora-WaveSpeed-AI.safetensors', 'Qwen/Qwen-Image-2512', 'Qwen-Image', 'text-to-image', '["aznten"]', 'qwen-image-text-to-image-2512-lora', '', ''),
  ('d33pstateten', 'pytorch_lora_weights.safetensors', 'krea/Krea-2-Raw', 'Krea', 'text-to-image', '["aznten"]', 'krea-v2-turbo-lora', '', ''),
  ('d33pstateLora', 'flux-asian-ten-v2-000024.safetensors', 'black-forest-labs/FLUX.1-dev', 'FLUX.1', 'text-to-image', '["asian ten"]', 'flux-1-dev-style-lora-inference', '', ''),
  ('asian-ten-wan21-lora', 'asian_ten_wan21.safetensors', 'Wan-AI/Wan2.1-T2V-14B', 'Wan 2.1', 'video-generation', '[]', 'wan2.1-lora-t2v', 'wan-video/wan2.1-with-lora', ''),
  ('aznten_Z-image_lora', 'aznten_Z-image_lora.safetensors', 'Z-Image', 'Z-Image', 'text-to-image', '["aznten"]', 'z-image-base-text-to-image-lora', '', ''),
  ('aznten-SDXL-photoreal', 'aznten-SDXL-photoreal.safetensors', 'stabilityai/stable-diffusion-xl-base-1.0', 'SDXL', 'text-to-image', '["aznten"]', 'sdxl-lora', '', ''),
  ('aznten_sdxl_runcomfy_v1', 'aznten_sdxl_runcomfy_v1.safetensors', 'stabilityai/stable-diffusion-xl-base-1.0', 'SDXL', 'text-to-image', '[]', 'sdxl-lora', '', ''),
  ('aznten_flux2-klein-9b_runcomfy', 'aznten_flux_2_klein_9b_runcomfy_v2_000003400.safetensors', 'FLUX.2 klein 9B', 'FLUX.2', 'text-to-image', '["aznten"]', 'flux-2-klein-9b-text-to-image-lora', '', ''),
  ('aznten_sdxl_freebuff', 'aznten_sdxl_freebuff.safetensors', 'stabilityai/stable-diffusion-xl-base-1.0', 'SDXL', 'text-to-image', '["aznten"]', 'sdxl-lora', '', '')
)
INSERT OR IGNORE INTO lora_library
  (id, repo, name, source, repo_url, file, file_url, base_model, base_family, pipeline, triggers_json,
   group_name, note, muapi_model, replicate_model, wavespeed_model)
SELECT 'D33pStateTech/' || slug, 'D33pStateTech/' || slug, slug, 'hf', 'https://huggingface.co/D33pStateTech/' || slug,
       file, 'https://huggingface.co/D33pStateTech/' || slug || '/resolve/main/' || file, base, family, pipeline,
       triggers, 'aznten', 'Imported from the legacy Aznten library.', muapi, replicate, wavespeed
FROM weights;

INSERT OR IGNORE INTO lora_verifications (lora_id, model_id, provider, job_id, ran_at) VALUES
  ('D33pStateTech/asian-ten-wan21-lora', 'wan-video/wan2.1-with-lora', 'replicate', 'dh3at2h43hrp00d10jnady2wt0', '2026-10-04'),
  ('D33pStateTech/aznten-Qwen-Image-2512-Lora-WaveSpeed-AI', 'qwen-image-text-to-image-2512-lora', 'muapi', '4984353a-0796-4af1-84f9-00451b6f086c', '2026-09-19'),
  ('D33pStateTech/aznten-flux-schnell-mimicpc', 'd33pstatetech-stack/aznten_replicate', 'replicate', '24y7pbccssrmw0d10gravv0r80', '2026-10-04'),
  ('D33pStateTech/aznten-flux-schnell-mimicpc', 'wavespeed-ai/flux-schnell-lora', 'wavespeed', '96bd0fe7d34f4bd6b0970f0e72f395fb', '2026-10-04'),
  ('D33pStateTech/d33pstateten', 'krea-v2-turbo-lora', 'muapi', '840e36f8-d765-4966-8e9b-6f8dc4808053', '2026-09-20');
