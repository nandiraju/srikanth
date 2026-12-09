#!/usr/bin/env python3
"""Rebuild asset/sky-occlusion.png (used by jets.js) after the background
frames change. Run from the repo root: python3 tools/bake-occlusion.py
Constants must match jets.js: SKY, OCC_W, OCC_FROM_FRAME."""
# Per-frame sky occlusion masks (frame vs empty-sky frame 1), one
# OCC_W x OCC_H cell per frame stacked vertically: 255 = open sky.
import numpy as np
from PIL import Image
FR='asset/nsri_frames'; SKY=(610,8,786,428); W=160; H=round(W*428/786); START=45; N=192; T=40
def cell(i):
    im=Image.open(f'{FR}/frame_{i:04d}.webp').convert('RGB').crop((SKY[0],SKY[1],SKY[0]+SKY[2],SKY[1]+SKY[3]))
    return np.asarray(im.resize((W,H),Image.BILINEAR,reducing_gap=None),dtype=np.int16)
base=cell(1)
rows=[]
for f in range(START,N):          # 0-based frame index f -> file f+1
    vis=(np.abs(cell(f+1)-base).max(axis=2)<=T)
    p=np.pad(vis,1,constant_values=True)
    er=np.ones_like(vis)
    for dy in (-1,0,1):
        for dx in (-1,0,1):
            er&=p[1+dy:1+dy+H,1+dx:1+dx+W]
    rows.append(er)
a=(np.vstack(rows)*255).astype(np.uint8)
Image.fromarray(a,'L').save('asset/sky-occlusion.png',optimize=True)
print(a.shape, START, H)
