#!/usr/bin/env python3
"""PP-DocLayoutV4 → due mlpackage (fp16, forma fissa)."""
import argparse, json, pathlib, traceback
import numpy as np
import torch
import coremltools as ct
import layout_model as L


def convert(module, inputs, in_names, out_names, path):
    with torch.no_grad():
        traced = torch.jit.trace(module, inputs, strict=False, check_trace=False)
    ml = ct.convert(
        traced,
        inputs=[ct.TensorType(name=n, shape=t.shape, dtype=np.float32) for n, t in zip(in_names, inputs)],
        outputs=[ct.TensorType(name=n, dtype=np.float32) for n in out_names],
        minimum_deployment_target=ct.target.macOS15,
        compute_precision=ct.precision.FLOAT16,
        convert_to="mlprogram",
        skip_model_load=True,
    )
    ml.save(str(path))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--weights", default=L.REPO)
    a = ap.parse_args()
    out = pathlib.Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    full = L.make_convertible(L.load(a.weights))
    enc, dec = L.Encoder(full).eval(), L.Decoder(full).eval()
    x = torch.rand(1, 3, 800, 800)
    with torch.no_grad():
        feats = enc(x)
    status = {}
    for name, mod, inp, ins, outs in (
        ("layout_encoder", enc, (x,), ["pixel_values"], L.ENCODER_OUT),
        ("layout_decoder", dec, feats, L.ENCODER_OUT, L.DECODER_OUT),
    ):
        try:
            convert(mod, inp, ins, outs, out / f"{name}.mlpackage")
            status[name] = "ok"
        except Exception as e:  # il resto del banco prova deve comunque partire
            traceback.print_exc()
            status[name] = f"{type(e).__name__}: {e}"[:500]
        print(name, status[name], flush=True)
    (out / "layout_status.json").write_text(json.dumps(status, indent=1))


if __name__ == "__main__":
    main()
