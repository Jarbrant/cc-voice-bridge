# Telephone bridge
- Schedule the initial greeting with the call-owned cancellable timer after compatible AI configuration; include the delay in the greeting guard deadline so startup audio cannot interrupt it and hangup cancels it.
- Keep telephone audibility claims separate from sent-byte and sample-clock estimates; these signals do not prove what the caller heard.
- The LiveKit SIP agent (agent.mjs) runs as a supervised child of server.mjs, off unless LIVEKIT_AGENT_ENABLED=true, because a media-stack crash must not take down the HTTP bridge and Render health check.
- The LiveKit agent admits only ALLOWED_CALLERS (sip.phoneNumber) and hangs up others via deleteRoom, because an open SIP number would let strangers spend OpenAI credits.
