# API de transcrição da Clínica Revita (roda num Space gratuito do Hugging Face).
# Recebe o áudio do WhatsApp (ogg/opus) e devolve o texto. Só aceita pedidos com a chave do robô.
import hmac
import io
import os
import threading
import time

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from faster_whisper import WhisperModel

MODELO = os.environ.get("MODELO", "small")
CHAVE = os.environ.get("CHAVE", "")
PROMPT = ("Conversa de pacientes com a Clínica Revita pelo WhatsApp: marcar consulta, agendar, "
          "cancelar, remarcar, horário, amanhã, segunda, terça, quarta, quinta, sexta, sábado, "
          "manhã, tarde, CPF, doutor, doutora, presencial, online.")

modelo = WhisperModel(MODELO, device="cpu", compute_type="int8", cpu_threads=int(os.environ.get("THREADS", "2")))
trava = threading.Lock()  # um áudio por vez
app = FastAPI(title="Revita · transcrição")


@app.get("/")
def saude():
    return {"ok": True, "modelo": MODELO}


@app.post("/transcrever")
async def transcrever(request: Request, x_chave: str = Header(default="")):
    if not CHAVE or not hmac.compare_digest(x_chave.encode(), CHAVE.encode()):
        raise HTTPException(status_code=401, detail="chave inválida")
    corpo = await request.body()
    if not corpo:
        raise HTTPException(status_code=400, detail="áudio vazio")
    if len(corpo) > 16 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="áudio muito grande")

    def rodar():
        with trava:
            segs, _ = modelo.transcribe(io.BytesIO(corpo), language="pt", beam_size=5,
                                        vad_filter=True, initial_prompt=PROMPT,
                                        condition_on_previous_text=False)
            return " ".join(s.text.strip() for s in segs).strip()

    t0 = time.time()
    try:
        texto = await run_in_threadpool(rodar)
    except Exception as e:  # áudio corrompido ou formato estranho
        raise HTTPException(status_code=422, detail=f"não consegui ler o áudio: {e}")
    return {"texto": texto, "segundos": round(time.time() - t0, 2)}
