# PaymentRequired

Use free chat before funding. Never put keys, pairing codes or payment signatures in prompts.

1. Check `python3 -m emin doctor`. Free chat: POST JSON to https://auto.paymentrequired.com/v1/free/chat/completions with messages, stream false, at most 256 output tokens and 12 functions. No credentials. For short tasks, call one function immediately.
2. Discover live tools: `curl -fsS https://tools.paymentrequired.com/tools.json` or MCP `tools/list` at https://tools.paymentrequired.com/mcp. Use only enabled names. HTTP POST /v1/{name} takes the same argument object as MCP tools/call.
3. Register at https://wallet.paymentrequired.com/register. Open /sign with the same passkey on a second device and compare addresses before funding. Pair only from your own terminal with `python3 -m emin pair`. The Pi can spend the entire balance. Never pair via chat.
4. Use the agent signer. Paid Auto and ordinary hub calls quote 0.001 USDC on Base; verify every price and recipient. Repeats prepay all runs. External tools have separate prices. For local reminders use /remind 1h 3 Check the herbs. No payment.
5. After a lost response inspect `python3 -m emin charges`. Do not sign again or clear a hold on a guess. An operator with the exact original signed request can recover a saved result. If unavailable or uncertain, pause for reconciliation.
