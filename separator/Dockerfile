# Separador do Esdras: Demucs (htdemucs_6s) em CPU — voz, violão/guitarra, bateria, baixo, teclado e outros.
FROM python:3.12-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# PyTorch só CPU (bem menor que a versão com CUDA)
RUN pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu torch==2.5.1 torchaudio==2.5.1
RUN pip install --no-cache-dir demucs==4.0.1 lameenc==1.8.1 "numpy<2"

# Os pesos do modelo entram na imagem (nenhum download quando o serviço liga)
ENV TORCH_HOME=/opt/torch
RUN python -c "from demucs.pretrained import get_model; get_model('htdemucs_6s')"

COPY separator.py engine.py /app/
WORKDIR /app
# MALLOC_ARENA_MAX: menos memória presa pelo alocador com várias threads.
# As threads do PyTorch são escolhidas pelo motor a partir do limite de CPU do contêiner
# (SEP_THREADS força um valor).
ENV PORT=8080 PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 MALLOC_ARENA_MAX=2
EXPOSE 8080
CMD ["python", "separator.py"]
