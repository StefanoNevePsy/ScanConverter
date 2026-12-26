#!/usr/bin/env python3
"""Encoder visivo di PaddleOCR-VL 1.8 → un mlpackage multifunzione (un bucket per
funzione, pesi condivisi: macOS 15)."""
import argparse, json, pathlib, shutil, traceback
import numpy as np
import torch
import coremltools as ct
from huggingface_hub import hf_hub_download
import vision_model as V


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--weights", help="model.safetensors (se manca si scarica)")
    ap.add_argument("--buckets", type=int, default=len(V.BUCKETS), help="quanti bucket convertire")
    a = ap.parse_args()
    out = pathlib.Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    weights = a.weights or hf_hub_download("PaddlePaddle/PaddleOCR-VL-1.8", "model.safetensors")
    net = V.Vision().load(weights)
    status, parts = {}, []
    for b in V.BUCKETS[:a.buckets]:
        name = V.bucket_name(b)
        try:
            mod = V.Bucket(net, b).eval()
            inputs = V.make_inputs(torch.zeros(3, *b), b)
            with torch.no_grad():
                traced = torch.jit.trace(mod, inputs, check_trace=False)
            ml = ct.convert(
                traced,
                inputs=[ct.TensorType(name=n, shape=t.shape, dtype=np.float32)
                        for n, t in zip(("image", "wy", "wxt", "mask"), inputs)],
                outputs=[ct.TensorType(name="tokens", dtype=np.float32)],
                minimum_deployment_target=ct.target.macOS15,
                compute_precision=ct.precision.FLOAT16,
                convert_to="mlprogram",
                skip_model_load=True,
            )
            part = out / f"_vision_{name}.mlpackage"
            ml.save(str(part))
            parts.append((name, part))
            status[name] = "ok"
            del ml, traced
        except Exception as e:
            traceback.print_exc()
            status[name] = f"{type(e).__name__}: {e}"[:500]
        print(name, status[name], flush=True)
    if parts:
        desc = ct.utils.MultiFunctionDescriptor()
        for name, part in parts:
            desc.add_function(str(part), src_function_name="main", target_function_name=name)
        desc.default_function_name = parts[0][0]
        ct.utils.save_multifunction(desc, str(out / "vision.mlpackage"))
        for _, part in parts:
            shutil.rmtree(part)
    (out / "vision_status.json").write_text(json.dumps(status, indent=1))


if __name__ == "__main__":
    main()
