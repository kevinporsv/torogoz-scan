# Exporta UVDoc (MIT, tanguymagne/UVDoc) a ONNX con la salida de malla 2D (1x2x45x31, en -1..1).
import sys, numpy as np, torch
sys.path.insert(0, 'UVDoc')
from utils import load_model, IMG_SIZE
m = load_model('UVDoc/model/best_model.pkl').eval()
class Only2D(torch.nn.Module):
    def __init__(s, m): super().__init__(); s.m = m
    def forward(s, x): return s.m(x)[0]
w = Only2D(m).eval()
x = torch.rand(1, 3, IMG_SIZE[1], IMG_SIZE[0])
torch.onnx.export(w, x, 'uvdoc_grid.onnx', input_names=['image'], output_names=['grid'], opset_version=17, do_constant_folding=True, dynamo=False)
import onnxruntime as ort
s = ort.InferenceSession('uvdoc_grid.onnx')
a = w(x).detach().numpy(); b = s.run(None, {'image': x.numpy()})[0]
print('forma', b.shape, 'diferencia máx', float(np.abs(a - b).max()))
assert b.shape == (1, 2, 45, 31) and np.abs(a - b).max() < 1e-3
