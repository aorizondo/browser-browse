#!/usr/bin/env python3
"""Genera Dockerfile (autocontenido, para pegarlo inline en Easypanel) a partir de Dockerfile.template + src/browser-admin.mjs."""
from pathlib import Path
root = Path(__file__).resolve().parent.parent
tpl = (root / "Dockerfile.template").read_text()
js = (root / "src/browser-admin.mjs").read_text().rstrip("\n")
assert "ADMINJS" not in js, "el script no puede contener el delimitador ADMINJS"
(root / "Dockerfile").write_text(tpl.replace("@@BROWSER_ADMIN@@", js))
print("Dockerfile regenerado")
