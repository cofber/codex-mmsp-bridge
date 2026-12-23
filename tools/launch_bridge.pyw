# -*- coding: utf-8 -*-
# Hidden launcher for codex-mmsp-bridge (pythonw / no console window).
# Node is located via: %NODE_EXE% -> PATH -> WorkBuddy bundled node -> default install path.
import glob
import os
import shutil
import subprocess

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SERVER = os.path.join(BASE, "src", "server.mjs")


def find_node():
    env = os.environ.get("NODE_EXE")
    if env and os.path.exists(env):
        return env
    found = shutil.which("node")
    if found:
        return found
    home = os.path.expanduser("~")
    patterns = [
        os.path.join(home, ".workbuddy", "binaries", "node", "versions", "*", "node.exe"),
        os.path.join(home, ".workbuddy", "binaries", "node", "*", "node.exe"),
        r"C:\Program Files\nodejs\node.exe",
        r"C:\Program Files (x86)\nodejs\node.exe",
    ]
    candidates = [p for pat in patterns for p in glob.glob(pat)]
    if candidates:
        return max(candidates)
    return "node"


if __name__ == "__main__":
    log = open(os.path.join(BASE, "launcher.log"), "a", encoding="utf-8")
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    subprocess.Popen([find_node(), SERVER], cwd=BASE, stdout=log, stderr=subprocess.STDOUT, creationflags=flags)
