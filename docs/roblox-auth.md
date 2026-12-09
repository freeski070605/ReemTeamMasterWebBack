# Roblox account integration

This integration adds Roblox identity provisioning without replacing ReemTeam's existing email/password authentication.

## Server configuration

Set `ROBLOX_SERVER_API_KEY` on the backend host to a long, random secret. Store the same value only in Roblox server-side configuration. Never place it in a LocalScript, ReplicatedStorage, a client RemoteEvent payload, or a client-visible configuration.

Do not commit the secret to Git.

## Endpoints

### POST /api/roblox/link/start

Requires the existing ReemTeam authentication middleware (`Authorization: Bearer <website JWT>`).

Creates a one-time 10-minute linking code for the signed-in ReemTeam account. The website should show this code to the user so they can enter it in the Roblox experience.

### POST /api/roblox/auth

Requires the `x-reemteam-roblox-key` header with the server-only key.

JSON body:

```json
{
  "robloxUserId": "123456789",
  "robloxUsername": "PlayerName",
  "linkCode": "OPTIONAL-ONE-TIME-CODE"
}
```

The Roblox server must populate the UserId and username from the server's Player object. Never accept these values from a client RemoteEvent without independently obtaining them from the server Player object.

- With a valid `linkCode`, links the Roblox identity to the existing signed-in ReemTeam account.
- Without a `linkCode`, finds the existing linked account or creates a new passwordless ReemTeam account.
- The endpoint returns a minimal account identity, not a general-purpose website JWT.
- Roblox UserIds are unique across ReemTeam accounts; one Roblox identity cannot be linked to multiple ReemTeam accounts.

## Important boundaries

- Existing website login, Square checkout, USD wallet, and RTC wallet flows remain separate and unchanged.
- Do not expose the backend server key or database credentials to Roblox clients.
- Do not expose website JWTs, Square credentials, or payment operations to Roblox clients.
- Add Roblox gameplay-specific endpoints with narrow permissions as needed; do not reuse unrestricted website financial endpoints.
- Roblox purchases must be processed through Roblox's approved purchase APIs and server-side receipt verification.
- Do not use Robux to fund RTC balances used for wagering, betting, cash-equivalent activity, or use outside Roblox. Roblox prohibits playable gambling, including simulated gambling. Monetization should be limited to compliant experience-only products such as cosmetics and non-wagering perks.
