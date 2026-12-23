# Upwatchly Verify Deployment

Run existing [Upwatchly](https://upwatchly.com) monitors after deployment. The step fails if any check fails, the API cannot confirm a result or the deadline expires. Add a rollback step in your workflow if you want to roll back on failure.

## Quick start

Create an API key in the monitors' workspace with the connection type **Public API**. Click **Deselect all**, open **Monitors** and select **Run checks**. **View** turns on by itself. Save the key as the GitHub Actions secret `UPWATCHLY_VERIFY_KEY`. This action needs no GitHub token permissions.

```yaml
- name: Deploy and wait for startup
  run: ./deploy.sh && ./wait-for-ready.sh

- name: Verify the API and checkout flow
  uses: upWatchly/verify-action@v1
  with:
    api-key: ${{ secrets.UPWATCHLY_VERIFY_KEY }}
    monitors: |
      ${{ vars.API_MONITOR_ID }}
      ${{ vars.CHECKOUT_PLAYWRIGHT_ID }}
    timeout: 120
```

## What counts as a pass

- **Browser and Playwright** — The action follows the command's `operationId` and checks that its result belongs to the requested monitor. Only `check: success` passes. A completed operation can still contain a failed check. Each command uses one browser run in the monitor's first region.
- **HTTP, TCP and ping** — The [REST API](https://public-api.upwatchly.com/v1/docs) schedules a probe. The action waits for a fresh observation timestamped after the request began. Probe history has no operation ID, so a new regularly scheduled observation also qualifies. Keep the runner clock synchronized. Allow enough time for the monitoring interval and ingestion delay.
- **Regions** — By default, one fresh passing region is sufficient per probe monitor. Any matching DOWN in the returned window fails the step. Set `regions` to require all listed regions for each monitor. This filters results and does not change the monitor configuration. A manual ping targets only the first configured region. Other regions follow their schedule. Use a separate step without `regions` for browser and Playwright monitors.

## Verify during maintenance

Place the maintenance action first. It closes the window at the end of the job, including after a failed verification. The maintenance key needs **Schedule and edit** under **Maintenance**.

```yaml
- uses: upWatchly/maintenance-action@v1
  with:
    api-key: ${{ secrets.UPWATCHLY_MAINTENANCE_KEY }}
    targets: monitor_http:${{ vars.API_MONITOR_ID }}

- run: ./deploy.sh && ./wait-for-ready.sh

- uses: upWatchly/verify-action@v1
  with:
    api-key: ${{ secrets.UPWATCHLY_VERIFY_KEY }}
    monitors: ${{ vars.API_MONITOR_ID }}
    regions: EU,NA
    timeout: 360
```

## Inputs

| Input | Required | Value |
| --- | --- | --- |
| `api-key` | Yes | Upwatchly REST API key |
| `monitors` | Yes | 1–10 distinct monitor UUIDs, comma-separated or one per line |
| `timeout` | No | Overall deadline in seconds, default 120, range 1–1800 |
| `regions` | No | Required probe regions, comma-separated or one per line |

Upwatchly limits manual checks to ten targets per organization per minute and one run per target per minute. Concurrent workflows share these limits. A rate limit fails the step. Retried requests reuse their original idempotency key. Normal API quotas and browser run charges apply.

## Development

Run `node --test` with Node.js 24. Tests use simulated API responses and a controlled clock.

## License

[MIT](LICENSE)
