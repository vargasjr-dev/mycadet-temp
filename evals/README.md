# Cadet evals

Run `./setup.sh` from the repository root. Start Docker and [Ollama](https://ollama.com/download)
on the host. The Docker assistant connects to the host's Ollama server on
port 11434. Pull the model once, then run trials on demand.

```sh
ollama pull qwen3.5:4b
evals run
```
