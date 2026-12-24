@echo off
title LabMate - LLM Server

:: === 1. PATHS & SERVER ===
:: Path to your extracted llama.cpp binary folder (contains llama-server.exe)
set "LLAMA_DIR=C:\path\to\llama.cpp"
:: Path to the directory containing your .gguf model files
set "MODELS_DIR=C:\path\to\models"
set "HOST=127.0.0.1"
set "PORT=8000"

:: === 2. MODEL OPTIONS (Uncomment ONE) ===
set "MODEL=Qwen3.5-9B-Uncensored-HauhauCS-Aggressive-Q4_K_M.gguf"
:: set "MODEL=Qwen3.5-9B-Q5_K_S-5.10bpw.gguf"
:: set "MODEL=gemma-4-E4B-it-Q4_K_M.gguf"
:: set "MODEL=gemma-4-E2B-it-qat-UD-Q4_K_XL.gguf"

:: === 3. RUN TEMPLATE ===
cd /d "%LLAMA_DIR%"
llama-server.exe -m "%MODELS_DIR%\%MODEL%" -ngl 99 -c 65536 -np 1 -mg 0 --host %HOST% --port %PORT% --jinja --reasoning on
pause
