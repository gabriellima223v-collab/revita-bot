---
title: Revita Transcricao
emoji: 🎧
colorFrom: purple
colorTo: pink
sdk: docker
app_port: 7860
pinned: false
---

# Revita · transcrição de áudio

API própria que o robô do WhatsApp da Clínica Revita usa para ouvir os áudios dos pacientes.
Whisper (modelo `small`, faster-whisper) rodando em CPU. Precisa do segredo `CHAVE` nas configurações do Space.

- `GET /` → saúde
- `POST /transcrever` (corpo = áudio ogg/opus, cabeçalho `X-Chave`) → `{"texto": "..."}`
