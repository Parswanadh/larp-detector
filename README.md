# larp-detector

Detect when someone is bluffing ("LARPing") while talking about a topic.
Participants open a link, get a topic (typed or random), and talk. Audio is analysed in chunks
while they speak, producing a live **bluff meter**, then a full, reasoned report.

> Status: planning. The product spec lives in [`PRD.md`](./PRD.md) (coming next). Propose changes via pull request.

## Contributing
- Work on a branch, open a PR. Do not push to `main`.
- Never commit secrets. Use `.env` (git-ignored); see `.env.example`.
