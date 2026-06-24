# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this repo is

A **Claude Code plugin marketplace** named `nanoseil`. It ships one plugin, `nsos`
(the "Nanoseil Operating System adapter"), which connects a Claude Code agent to the
NSOS backend — a Cloudflare Worker that exposes file storage (R2), semantic search
(Vectorize), and a WebUI dispatch channel. The NSOS worker itself lives in a separate
repo; this repo only contains the client-side adapter that Claude Code loads.
