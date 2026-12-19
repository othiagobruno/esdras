"""Gera desktop/separator/model.onnx: o htdemucs_6s (o mesmo modelo do servidor) para rodar na GPU do Mac.

    pip install -r desktop/scripts/model-requirements.txt && python desktop/scripts/export-model.py

O espectrograma (STFT/iSTFT) fica de fora, porque o WebGPU não tem números complexos: quem calcula é
separator/dsp.mjs. Os pesos originais são float16; guardamos assim (metade do tamanho) com uma conversão
para float32 na carga. No fim, confere a saída com a do PyTorch e falha se não for a mesma.
"""

import os
import tempfile

import numpy as np
import onnx
import onnxruntime as ort
import torch
from demucs.pretrained import get_model
from onnx import TensorProto, helper, numpy_helper

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "separator", "model.onnx")
SOURCES = ["drums", "bass", "other", "vocals", "guitar", "piano"]  # a ordem usada em separator/worker.mjs
MIN_DB = 70.0

torch.backends.mha.set_fastpath_enabled(False)
model = get_model("htdemucs_6s").models[0].eval()
assert list(model.sources) == SOURCES, model.sources
seg = int(model.segment * model.samplerate)
assert seg == 343980, seg

torch.manual_seed(1)
t = torch.arange(seg) / model.samplerate
tones = sum(torch.sin(2 * torch.pi * f * t) for f in (82.4, 220.0, 329.6, 1046.5))
mix = torch.stack([tones, tones.roll(400)])[None] * 0.3 + torch.randn(1, 2, seg) * 0.3
with torch.no_grad():
    spec = model._magnitude(model._spec(mix))


class Core(torch.nn.Module):
    """O modelo sem a STFT: recebe o espectrograma pronto e devolve os dois ramos separados."""

    def __init__(self):
        super().__init__()
        self.m = model

    def forward(self, mix, spec):
        out = {}

        def mask(_z, v):
            out["freq"] = v
            return v

        self.m._spec = lambda _x: spec
        self.m._magnitude = lambda z: z
        self.m._mask = mask
        self.m._ispec = lambda _z, _length: torch.zeros(1)
        time = self.m(mix)
        return out["freq"], time


core = Core()
with tempfile.TemporaryDirectory() as tmp, torch.no_grad():
    want = core(mix, spec)
    raw = os.path.join(tmp, "raw.onnx")
    torch.onnx.export(core, (mix, spec), raw, input_names=["mix", "spec"], output_names=["freq", "time"],
                      opset_version=17, do_constant_folding=True)
    proto = onnx.load(raw)

weights, casts = [], []
for w in proto.graph.initializer:
    if w.data_type == TensorProto.FLOAT and np.prod(w.dims) >= 1024:
        half = w.name + "_half"
        weights.append(numpy_helper.from_array(numpy_helper.to_array(w).astype(np.float16), half))
        casts.append(helper.make_node("Cast", [half], [w.name], to=TensorProto.FLOAT))
    else:
        weights.append(w)
nodes = casts + list(proto.graph.node)
del proto.graph.initializer[:], proto.graph.node[:]
proto.graph.initializer.extend(weights)
proto.graph.node.extend(nodes)

blob = proto.SerializeToString()
got = ort.InferenceSession(blob).run(None, {"mix": mix.numpy(), "spec": spec.numpy()})
for name, a, b in zip(("freq", "time"), want, got):
    a = a.numpy()
    db = 10 * np.log10((a**2).sum() / ((a - b) ** 2).sum())
    print(f"{name}: diferença {db:.1f} dB abaixo do sinal")
    assert db > MIN_DB, f"{name}: a conversão mudou o resultado"

with open(OUT, "wb") as f:
    f.write(blob)
print(f"{os.path.normpath(OUT)}: {len(blob) / 1e6:.1f} MB")
