@echo off
title MetaBridge - Bulk Photo Metadata Tool
echo Starting MetaBridge on http://127.0.0.1:4173 ...
start "" http://127.0.0.1:4173
node "%~dp0server.js"
pause
