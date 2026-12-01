# MANSUR VOICE v0.3 — providers (experimental integration)

The existing voice settings and SQLite schema are preserved. The new provider-specific consents default to false. OpenAI text still uses its original separate consent. No automatic cross-provider fallback.

- Azure Speech (East US): short-audio STT requires an explicit Kazakh or Russian selection, TTS Daulet/Dmitry. F0 resource is owner-confirmed. No automatic mixed-language Azure recognition.
- ElevenLabs: Scribe v3 STT, Eleven v4 TTS with the owner-selected Adi voice ID. Auto language is supported for STT; real mixed-language quality needs testing. Adi is used for both languages; Azure voice selection has no effect on Adi.
- OpenAI gpt-transcribe remains optional; direct test returned 403 model_not_found. Leave disabled until access is restored.
- Cloud keys are supplied via stdin only, in this order, skipping disabled providers: OpenAI, Azure, ElevenLabs. No key in the repository or environment variables. Use trusted OS storage. No remote access.

## Startup parameters

Set MANSUR_ENABLE_OPENAI=1, MANSUR_ENABLE_OPENAI_STT=0, MANSUR_ENABLE_AZURE_STT=1, MANSUR_ENABLE_AZURE_TTS=1, MANSUR_ENABLE_ELEVEN_STT=1, MANSUR_ENABLE_ELEVEN_TTS=1 only after owner approval.

Explicit local budget ceilings (USD, not actual invoice charges): MANSUR_AZURE_STT_MAX_USD_PER_HOUR (minimum 1), MANSUR_AZURE_MAX_USD_PER_MILLION (minimum 15), MANSUR_ELEVEN_STT_MAX_USD_PER_HOUR (minimum 1), MANSUR_ELEVEN_TTS_MAX_USD_PER_MILLION (minimum 200). Verify the actual plan and any selected voice multipliers; raise ceilings when necessary. F0 charges may be zero and subscription credits are not USD charges. Local estimates deliberately do not claim actual provider credit usage. Check the provider dashboards for real remaining quota; no automatic paid upgrade. Existing local USD budgets still apply, including free-tier Azure estimates.

In the UI, select each provider and grant its individual consent before use. For an economical daily configuration, Azure STT with an explicit language and Azure TTS; for multilingual automatic STT, Scribe v3; for premium TTS, Adi. Disable autoplay to conserve credits.

See [VOICE_V0.3.md](VOICE_V0.3.md) for baseline procedures. Before deployment run npm run lint, npm test, npm run build; back up .mansur-data with server stopped. Real speech acceptance on a trusted Windows host is required before merge.

## Windows launcher

`start-mansur-voice-all.cmd` is an optional interactive pilot launcher for a trusted personal host. It prompts for explicit rate-ceiling approval, the local password and three hidden keys. It uses the existing stdin credential path and does not persist keys. Prefer the OS secret store for routine use. The launcher cannot determine actual subscription rates, voice multipliers, or remaining credits. Check them before approving. It does not install dependencies or change the database location. Run lint/test/build before starting. The default $0.05 per-turn limit may reject long ElevenLabs readings; shorten the answer or select Azure rather than increasing the limit automatically. The configured local ceilings are not provider-level quota enforcement.
