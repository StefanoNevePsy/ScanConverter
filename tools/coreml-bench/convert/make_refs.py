#!/usr/bin/env python3
"""Ingressi e uscite di riferimento (PyTorch) per il programma di prova.

Le pagine e i ritagli sono inventati qui: nessun documento vero finisce
nell'artefatto del workflow.
"""
import argparse, json, math, pathlib
import numpy as np
import torch
from PIL import Image, ImageDraw, ImageFont
from huggingface_hub import hf_hub_download
import layout_model as L
import vision_model as V

FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSerif{}.ttf"
WORDS = ("Il terapeuta osserva il ricordo mentre la persona segue con lo sguardo il movimento delle dita "
         "e annota le sensazioni del corpo le emozioni e i pensieri che emergono durante la seduta poi "
         "si ferma respira e chiede che cosa nota adesso prima di continuare con la serie successiva ").split()


def font(size, bold=False):
    return ImageFont.truetype(FONT.format("-Bold" if bold else ""), size)


def lines(d, x, y, width, n, size, start=0):
    f, i, out = font(size), start, []
    for row in range(n):
        line = ""
        while d.textlength(line + WORDS[i % len(WORDS)], font=f) < width:
            line += WORDS[i % len(WORDS)] + " "
            i += 1
        d.text((x, y + row * int(size * 1.45)), line.strip(), font=f, fill=0)
        out.append(line.strip())
    return out


def page(seed):
    im = Image.new("RGB", (1900, 2700), "white")
    d = ImageDraw.Draw(im)
    d.text((200, 90), "Manuale di prova — capitolo %d" % seed, font=font(30), fill="gray")
    d.text((200, 220), "La desensibilizzazione", font=font(80, True), fill=0)
    lines(d, 200, 380, 1500, 8, 40, seed * 3)
    d.text((200, 920), "Le fasi del lavoro", font=font(52, True), fill=0)
    lines(d, 200, 1030, 1500, 6, 40, seed * 7)
    for r in range(5):
        for c in range(3):
            d.rectangle([200 + c * 500, 1450 + r * 90, 700 + c * 500, 1540 + r * 90], outline=0, width=3)
            d.text((225 + c * 500, 1472 + r * 90), WORDS[(seed + r * 3 + c) % len(WORDS)], font=font(36), fill=0)
    lines(d, 200, 1980, 1500, 9, 40, seed * 11)
    d.text((930, 2590), str(40 + seed), font=font(32), fill=0)
    return im


def crop(kind):
    w, h, size, n = {"riga": (1500, 62, 40, 1), "paragrafo": (1520, 190, 40, 3),
                     "blocco": (1540, 420, 40, 7), "riquadro": (900, 880, 40, 14)}[kind]
    im = Image.new("RGB", (w, h), "white")
    text = lines(ImageDraw.Draw(im), 10, 6, w - 20, n, size, len(kind))
    return im, " ".join(text)


def smart_resize(w, h, f=28):
    """Come libmtmd/Transformers: multipli di 28 entro i pixel minimi e massimi."""
    hh, ww = max(f, round(h / f) * f), max(f, round(w / f) * f)
    if hh * ww > V.MAX_PIXELS:
        b = math.sqrt(h * w / V.MAX_PIXELS)
        hh, ww = max(f, math.floor(h / b / f) * f), max(f, math.floor(w / b / f) * f)
    elif hh * ww < V.MIN_PIXELS:
        b = math.sqrt(V.MIN_PIXELS / (h * w))
        hh, ww = math.ceil(h * b / f) * f, math.ceil(w * b / f) * f
    return ww, hh


def fit(w, h):
    """Bucket più piccolo che contiene il ritaglio; altrimenti lo si riduce."""
    ok = [b for b in V.BUCKETS if b[0] >= h and b[1] >= w]
    if ok:
        return min(ok, key=lambda b: b[0] * b[1]), (w, h)
    b = max(V.BUCKETS, key=lambda b: min(1, b[0] / h, b[1] / w))
    s = min(b[0] / h, b[1] / w)
    return b, (max(28, int(w * s // 28) * 28), max(28, int(h * s // 28) * 28))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--layout-weights", default=L.REPO)
    ap.add_argument("--vision-weights")
    a = ap.parse_args()
    out = pathlib.Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    cases = []

    def dump(name, t):
        arr = t.detach().float().contiguous().numpy()
        arr.astype("<f4").tofile(out / f"{name}.bin")
        return {"file": f"{name}.bin", "shape": list(arr.shape)}

    full = L.make_convertible(L.load(a.layout_weights))
    enc, dec = L.Encoder(full).eval(), L.Decoder(full).eval()
    for i in range(3):
        im = page(i + 1)
        im.save(out / f"pagina{i + 1}.png")
        x = torch.from_numpy(np.asarray(im.resize((800, 800), Image.BICUBIC), np.float32) / 255).permute(2, 0, 1)[None]
        with torch.no_grad():
            feats = enc(x)
            res = dec(*feats)
        f = {n: dump(f"p{i}_{n}", t) for n, t in zip(L.ENCODER_OUT, feats)}
        r = {n: dump(f"p{i}_{n}", t) for n, t in zip(L.DECODER_OUT, res) if n in ("logits", "boxes", "warp")}
        cases.append({"model": "layout_encoder", "name": f"pagina{i + 1}", "check": "tensor",
                      "inputs": {"pixel_values": dump(f"p{i}_pixel_values", x)}, "outputs": f})
        cases.append({"model": "layout_decoder", "name": f"pagina{i + 1}", "check": "detections",
                      "inputs": f, "outputs": r})

    weights = a.vision_weights or hf_hub_download("PaddlePaddle/PaddleOCR-VL-1.8", "model.safetensors")
    net = V.Vision().load(weights)
    for kind in ("riga", "paragrafo", "blocco", "riquadro"):
        im, text = crop(kind)
        im.save(out / f"{kind}.png")
        bucket, size = fit(*smart_resize(*im.size))
        t = torch.from_numpy(np.asarray(im.resize(size, Image.BICUBIC), np.float32) / 127.5 - 1).permute(2, 0, 1)
        inputs = V.make_inputs(t, bucket)
        with torch.no_grad():
            res = V.Bucket(net, bucket).eval()(*inputs)
        cases.append({"model": "vision", "function": V.bucket_name(bucket), "name": kind, "check": "tokens",
                      "inputs": {n: dump(f"{kind}_{n}", v) for n, v in zip(("image", "wy", "wxt", "mask"), inputs)},
                      "outputs": {"tokens": dump(f"{kind}_tokens", res)},
                      "grid": [bucket[1] // 28, size[1] // 28, size[0] // 28],  # colonne bucket, righe, colonne valide
                      "png": f"{kind}.png", "text": text})
        print(kind, size, "->", V.bucket_name(bucket), flush=True)
    (out / "manifest.json").write_text(json.dumps({"cases": cases}, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
