"""PP-DocLayoutV4 (Transformers) diviso in due parti convertibili in Core ML.

A «encoder»: backbone + encoder ibrido (convoluzioni e un solo blocco di
attenzione): la parte che ha speranza di girare sul Neural Engine.
B «decoder»: selezione dei 300 riquadri, attenzione deformabile
(grid_sample, topk, gather), ordine di lettura.
"""
import torch
from torch import nn
from transformers import AutoModelForObjectDetection

REPO = "PaddlePaddle/PP-DocLayoutV4_safetensors"


def _deform_rank5(self, hidden_states, attention_mask=None, encoder_hidden_states=None,
                  encoder_attention_mask=None, position_embeddings=None, reference_points=None,
                  spatial_shapes=None, spatial_shapes_list=None, level_start_index=None, **kwargs):
    """Stessa attenzione deformabile, senza tensori di rango 6 (Core ML arriva a 5)."""
    if position_embeddings is not None:
        hidden_states = hidden_states + position_embeddings
    b, q, d = hidden_states.shape
    h, levels, pts = self.n_heads, self.n_levels, self.n_points
    dh = d // h
    value = self.value_proj(encoder_hidden_states)
    offsets = self.sampling_offsets(hidden_states).view(b, q, h * levels, pts, 2)
    weights = self.attention_weights(hidden_states).view(b, q, h, levels * pts).softmax(-1)
    ref = reference_points[:, :, 0, :]  # (b, q, 4 o 10): uguale per tutti i livelli
    xy = ref[..., :2].view(b, q, 1, 1, 2)
    wh = ref[..., 2:4].view(b, q, 1, 1, 2)
    loc = xy + offsets / pts * wh * 0.5
    grid = (2 * loc - 1).view(b, q, h, levels, pts * 2).permute(0, 2, 1, 3, 4)  # b,h,q,L,pts*2
    sampled, start = [], 0
    for level, (hh, ww) in enumerate(spatial_shapes_list):
        v = value[:, start:start + hh * ww].transpose(1, 2).reshape(b * h, dh, hh, ww)
        start += hh * ww
        g = grid[:, :, :, level].reshape(b * h, q, pts, 2)
        sampled.append(torch.nn.functional.grid_sample(v, g, mode="bilinear", padding_mode="zeros",
                                                       align_corners=False))
    values = torch.cat(sampled, -1)  # b*h, dh, q, L*pts
    w = weights.permute(0, 2, 1, 3).reshape(b * h, 1, q, levels * pts)
    out = (values * w).sum(-1).view(b, h * dh, q).transpose(1, 2)
    return self.output_proj(out), None


def load(path=REPO):
    return AutoModelForObjectDetection.from_pretrained(path, attn_implementation="eager").eval()


def make_convertible(full):
    """Sostituisce l'attenzione deformabile con la versione di rango <= 5."""
    import types
    for mod in full.modules():
        if type(mod).__name__ == "PPDocLayoutV4MultiscaleDeformableAttention":
            mod.forward = types.MethodType(_deform_rank5, mod)
        elif type(mod).__name__ == "PPDocLayoutV4SinePositionEmbedding":
            # La forma è fissa (25×25): la tabella diventa una costante. Calcolata
            # dal grafo, coremltools mescola int32 e float32 e si ferma.
            const = mod(25, 25, torch.device("cpu"), torch.float32).clone()
            mod.forward = lambda *a, _c=const, **k: _c
    return full


class Encoder(nn.Module):
    def __init__(self, full):
        super().__init__()
        self.m = full.model

    def forward(self, pixel_values):
        m = self.m
        mask = torch.ones((1, 800, 800))
        features = m.backbone(pixel_values, mask)
        proj = [m.encoder_input_proj[i](src) for i, (src, _) in enumerate(features)]
        enc = m.encoder(proj).last_hidden_state
        s0, s1, s2 = [m.decoder_input_proj[i](f) for i, f in enumerate(enc)]
        return s0, s1, s2, enc[m.config.deform_level]


class Decoder(nn.Module):
    def __init__(self, full):
        super().__init__()
        self.m = full.model
        shapes = ((100, 100), (50, 50), (25, 25))
        self.shapes = shapes
        anchors, valid = self.m.generate_anchors(shapes, dtype=torch.float32)
        # «inf» nelle celle non valide: in fp16 diventerebbe un problema.
        self.register_buffer("anchors", torch.nan_to_num(anchors, posinf=1e4, neginf=-1e4))
        self.register_buffer("valid", valid.to(torch.float32))

    def forward(self, s0, s1, s2, deform):
        m = self.m
        flat = torch.cat([s.flatten(2).transpose(1, 2) for s in (s0, s1, s2)], 1)
        spatial = torch.tensor(self.shapes, dtype=torch.long)
        starts = torch.tensor([0, 10000, 12500], dtype=torch.long)
        memory = m.enc_output(self.valid * flat)
        cls = m.enc_score_head(memory)
        box = m.enc_bbox_head(memory) + self.anchors
        _, top = torch.topk(cls.max(-1).values, m.config.num_queries, dim=1)
        ref = box.gather(1, top.unsqueeze(-1).repeat(1, 1, box.shape[-1]))
        target = memory.gather(1, top.unsqueeze(-1).repeat(1, 1, memory.shape[-1]))
        out = m.decoder(
            inputs_embeds=target,
            encoder_hidden_states=flat,
            reference_points=ref,
            spatial_shapes=spatial,
            spatial_shapes_list=list(self.shapes),
            level_start_index=starts,
        )
        warp = m.deform_head(deform)
        return (out.logits, out.intermediate_reference_points[:, -1], out.relative_order_logits,
                out.successor_order_logits, warp)


ENCODER_OUT = ["s0", "s1", "s2", "deform"]
DECODER_OUT = ["logits", "boxes", "relative_order", "successor_order", "warp"]
