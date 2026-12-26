"""Encoder visivo + proiettore di PaddleOCR-VL 1.8 a forma fissa («bucket»).

Stessi pesi e stessa matematica di Transformers, riscritta per Core ML:
canali in prima posizione, convoluzioni 1×1 al posto dei lineari, attenzione
spezzata per testa. Il ritaglio sta in alto a sinistra del bucket; il resto è
riempimento, escluso con la maschera di attenzione, così i token validi sono
gli stessi che si avrebbero senza riempimento.
"""
import math
import torch
import torch.nn.functional as F
from safetensors import safe_open
from torch import nn

PATCH, DIM, HEADS, FFN, LAYERS, OUT, SIDE = 14, 1152, 16, 4304, 27, 1024, 27
HD = DIM // HEADS
# (altezza, larghezza) in pixel, multipli di 28. Scelte sulle zone di 28 pagine
# vere (504 ritagli): coprono righe, paragrafi, blocchi e tabelle.
BUCKETS = [(112, 1792), (224, 1792), (448, 1792), (1008, 1008)]
MIN_PIXELS, MAX_PIXELS = 112896, 1003520


def bucket_name(b):
    return f"h{b[0]}w{b[1]}"


class Norm(nn.Module):
    """LayerNorm sui canali di un tensore [1, C, 1, N]."""

    def __init__(self, dim, eps):
        super().__init__()
        self.weight = nn.Parameter(torch.ones(dim))
        self.bias = nn.Parameter(torch.zeros(dim))
        self.eps = eps

    def forward(self, x):
        x = x.permute(0, 2, 3, 1)
        x = F.layer_norm(x, (x.shape[-1],), self.weight, self.bias, self.eps)
        return x.permute(0, 3, 1, 2)


class Block(nn.Module):
    def __init__(self):
        super().__init__()
        self.norm1, self.norm2 = Norm(DIM, 1e-6), Norm(DIM, 1e-6)
        self.q, self.k, self.v, self.o = (nn.Conv2d(DIM, DIM, 1) for _ in range(4))
        self.fc1, self.fc2 = nn.Conv2d(DIM, FFN, 1), nn.Conv2d(FFN, DIM, 1)

    def forward(self, x, cos, sin, mask):
        y = self.norm1(x)
        q, k, v = self.q(y), self.k(y), self.v(y)
        out = []
        for h in range(HEADS):
            qh, kh, vh = (t[:, h * HD:(h + 1) * HD] for t in (q, k, v))
            qh = qh * cos + torch.cat((-qh[:, HD // 2:], qh[:, :HD // 2]), 1) * sin
            kh = kh * cos + torch.cat((-kh[:, HD // 2:], kh[:, :HD // 2]), 1) * sin
            qh = qh.squeeze(2).transpose(1, 2)                      # 1,N,hd
            a = torch.matmul(qh * (HD ** -0.5), kh.squeeze(2)) + mask  # 1,N,N
            a = a.softmax(-1)
            out.append(torch.matmul(a, vh.squeeze(2).transpose(1, 2)).transpose(1, 2))
        x = x + self.o(torch.cat(out, 1).unsqueeze(2))
        return x + self.fc2(F.gelu(self.fc1(self.norm2(x)), approximate="tanh"))


class Vision(nn.Module):
    def __init__(self):
        super().__init__()
        self.patch = nn.Conv2d(3, DIM, PATCH, PATCH)
        self.pos = nn.Parameter(torch.zeros(1, DIM, SIDE, SIDE))
        self.blocks = nn.ModuleList(Block() for _ in range(LAYERS))
        self.post = Norm(DIM, 1e-6)
        self.pre = Norm(DIM, 1e-5)
        self.l1 = nn.Linear(DIM * 4, DIM * 4)
        self.l2 = nn.Linear(DIM * 4, OUT)

    def load(self, weights_file, theta=10000.0):
        sd = {}
        with safe_open(weights_file, "pt") as f:
            def get(name):
                return f.get_tensor(name).float()

            def pair(dst, src, conv=True):
                w = get(src + ".weight")
                sd[dst + ".weight"] = w[:, :, None, None] if conv else w
                sd[dst + ".bias"] = get(src + ".bias")

            v = "visual.vision_model."
            sd["patch.weight"] = get(v + "embeddings.patch_embedding.weight")
            sd["patch.bias"] = get(v + "embeddings.patch_embedding.bias")
            sd["pos"] = get(v + "embeddings.position_embedding.weight").T.reshape(1, DIM, SIDE, SIDE)
            for i in range(LAYERS):
                s, d = f"{v}encoder.layers.{i}.", f"blocks.{i}."
                pair(d + "norm1", s + "layer_norm1", False)
                pair(d + "norm2", s + "layer_norm2", False)
                for a in "qkv":
                    pair(d + a, s + f"self_attn.{a}_proj")
                pair(d + "o", s + "self_attn.out_proj")
                pair(d + "fc1", s + "mlp.fc1")
                pair(d + "fc2", s + "mlp.fc2")
            pair("post", v + "post_layernorm", False)
            pair("pre", "mlp_AR.pre_norm", False)
            pair("l1", "mlp_AR.linear_1", False)
            pair("l2", "mlp_AR.linear_2", False)
        self.load_state_dict(sd)
        self.theta = theta
        return self.eval()


def rotary(hp, wp, theta):
    inv = 1.0 / (theta ** (torch.arange(0, HD // 2, 2).float() / (HD // 2)))
    rows = torch.arange(hp).repeat_interleave(wp).float()
    cols = torch.arange(wp).repeat(hp).float()
    f = torch.cat([rows[:, None] * inv, cols[:, None] * inv], 1)  # N, hd/2
    f = torch.cat([f, f], 1).T[None, :, None, :]                  # 1, hd, 1, N
    return f.cos(), f.sin()


class Bucket(nn.Module):
    def __init__(self, net, bucket):
        super().__init__()
        self.net = net
        self.hp, self.wp = bucket[0] // PATCH, bucket[1] // PATCH
        cos, sin = rotary(self.hp, self.wp, net.theta)
        self.register_buffer("cos", cos)
        self.register_buffer("sin", sin)

    def forward(self, image, wy, wxt, mask):
        n, hp, wp = self.net, self.hp, self.wp
        x = n.patch(image)                                      # 1,C,hp,wp
        x = x + torch.matmul(torch.matmul(wy, n.pos), wxt)
        x = x.reshape(1, DIM, 1, hp * wp)
        for b in n.blocks:
            x = b(x, self.cos, self.sin, mask)
        x = n.pre(n.post(x))
        # Fusione 2×2: (righe, colonne) a blocchi, con i canali più veloci.
        x = x.reshape(DIM, hp // 2, 2, wp // 2, 2).permute(1, 3, 2, 4, 0)
        x = x.reshape(1, hp * wp // 4, DIM * 4)
        return n.l2(F.gelu(n.l1(x)))                            # 1, N/4, 1024


def interp_matrix(n, valid):
    """Righe: patch del bucket; colonne: griglia 27×27 (bilineare come F.interpolate)."""
    m = torch.zeros(n, SIDE)
    for i in range(valid):
        c = min(max((i + 0.5) * SIDE / valid - 0.5, 0.0), SIDE - 1.0)
        lo = int(math.floor(c))
        hi = min(lo + 1, SIDE - 1)
        m[i, lo] += 1 - (c - lo)
        m[i, hi] += c - lo
    return m


def make_inputs(crop, bucket):
    """crop: tensore [3, h, w] già normalizzato, h e w multipli di 28."""
    hp, wp = bucket[0] // PATCH, bucket[1] // PATCH
    h, w = crop.shape[1] // PATCH, crop.shape[2] // PATCH
    image = torch.zeros(1, 3, *bucket)
    image[0, :, :crop.shape[1], :crop.shape[2]] = crop
    valid = torch.zeros(hp, wp, dtype=torch.bool)
    valid[:h, :w] = True
    mask = torch.where(valid.reshape(1, 1, -1), 0.0, -1e4)
    return image, interp_matrix(hp, h)[None, None], interp_matrix(wp, w).T[None, None], mask


def valid_tokens(out, crop_shape, bucket):
    """Dai token del bucket tiene solo quelli del ritaglio, nell'ordine giusto."""
    bw = bucket[1] // PATCH // 2
    h, w = crop_shape[1] // PATCH // 2, crop_shape[2] // PATCH // 2
    idx = [r * bw + c for r in range(h) for c in range(w)]
    return out[0, idx]
