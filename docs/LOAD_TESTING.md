# Load testing

`scripts/loadtest.js` simulates website visitors the same way the real widget behaves:

1. Creates a session over REST.
2. Opens a `/widget` Socket.IO connection.
3. Sends page views and chat messages, waiting for the server acknowledgement of each.
4. Stays connected for a hold period.

## Procedure

1. Use a **non-production** instance. The script creates real conversations.
2. Choose a target workspace with enough headroom. Each new conversation uses the monthly conversation quota, and live tracking is capped by `max_concurrent_visitors`. Options:
   - the seeded demo workspace (Business plan);
   - an internal or enterprise workspace with raised `custom_limits`.
3. Copy that website's widget key (Dashboard → Websites → Install, or the `demo_widget_key` setting).
4. Run:

   ```bash
   npm run loadtest -- --url http://staging.example:3000 --key wk_xxx --visitors 500 --messages 3 --rate 4 --hold 60
   ```

   | Flag | Meaning |
   |---|---|
   | `--visitors` | Total simulated visitors |
   | `--messages` | Chat messages per visitor (1–3 s apart) |
   | `--rate` | New visitors per second |
   | `--hold` | Seconds each visitor stays connected after its messages |

   Peak concurrency is roughly `rate × (messages × 2 s + hold)`.
5. Watch **/admin → Server monitoring** during the run: event-loop lag, memory, DB latency and live connections.
6. Record the JSON report it prints: socket connect and message-ack percentiles, failures and error codes.

The widget REST API allows **300 requests/minute per IP**. From a single load-generator machine keep `--rate` at 4 or below. For higher arrival rates, run the script from several machines at once.

For a multi-node test, set `REDIS_URL` on every web node, run 2 or more nodes behind a sticky load balancer, and repeat. Check that agents connected to node A receive messages from visitors on node B.

## Measured results

The table records actual measured runs only. Add a row for each environment you test.

| Date | Environment | Run | Peak concurrent visitors (approx.) | Result |
|---|---|---|---|---|
| 2026-12-08 | Dev laptop: AMD Ryzen 7 7435HS (16 threads), 25 GB RAM, Windows 11, Node 22.14, **single process, SQLite**, load generator on the same machine | `--visitors 200 --messages 2 --rate 4 --hold 5` (demo workspace, keyword AI bot replying to every message) | ~40 | 200/200 sessions and sockets, 400/400 messages, 0 errors. Socket connect p50/p95/p99 = 6/13/17 ms. Message ack p50/p95/p99/max = 10/17/23/25 ms. |

This baseline is not a capacity figure. It shows that the pipeline is correct and fast at low concurrency. It does not measure the limits of a production deployment. Before launch:

- run the procedure on production-like infrastructure (PostgreSQL, Redis, 2+ nodes, a separate load generator);
- raise `--visitors` and `--hold` until p95 ack latency or event-loop lag degrades;
- record the results above.
