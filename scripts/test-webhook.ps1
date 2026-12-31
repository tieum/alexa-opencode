$base = "http://127.0.0.1:8787/alexa/webhook"

# 1. LaunchRequest
$launch = @'
{"version":"1.0","session":{"new":true,"sessionId":"amzn1.echo-api.session.test123","application":{"applicationId":"amzn1.ask.skill.test"}},"context":{"System":{"device":{"deviceId":"test"},"user":{"id":"test"},"application":{"applicationId":"amzn1.ask.skill.test"}}},"request":{"type":"LaunchRequest","requestId":"req-1","timestamp":"2026-12-30T10:00:00Z","locale":"en-US"}}
'@
Write-Host "== Launch =="
curl.exe -sS -X POST $base -H "Content-Type: application/json" -d $launch

# 2. IntentRequest — quick question
$intent = @'
{"version":"1.0","session":{"new":false,"sessionId":"amzn1.echo-api.session.test123","application":{"applicationId":"amzn1.ask.skill.test"}},"context":{"System":{"device":{"deviceId":"test"},"user":{"id":"test"},"application":{"applicationId":"amzn1.ask.skill.test"}}},"request":{"type":"IntentRequest","requestId":"req-2","timestamp":"2026-12-30T10:00:05Z","locale":"en-US","intent":{"name":"AskOpencodeIntent","confirmationStatus":"NONE","slots":{"Query":{"name":"Query","value":"Reply with exactly one word: PONG","confirmationStatus":"NONE"}}}}}
'@
Write-Host "`n== Intent (quick) =="
curl.exe -sS -X POST $base -H "Content-Type: application/json" -d $intent

# 3. Follow-up in same session (context continuity check)
$followup = @'
{"version":"1.0","session":{"new":false,"sessionId":"amzn1.echo-api.session.test123","application":{"applicationId":"amzn1.ask.skill.test"}},"context":{"System":{"device":{"deviceId":"test"},"user":{"id":"test"},"application":{"applicationId":"amzn1.ask.skill.test"}}},"request":{"type":"IntentRequest","requestId":"req-3","timestamp":"2026-12-30T10:01:00Z","locale":"en-US","intent":{"name":"AskOpencodeIntent","confirmationStatus":"NONE","slots":{"Query":{"name":"Query","value":"What did I just ask you? Answer in one short sentence.","confirmationStatus":"NONE"}}}}}
'@
Write-Host "`n== Follow-up =="
curl.exe -sS -X POST $base -H "Content-Type: application/json" -d $followup

# 4. SessionEndedRequest
$ended = @'
{"version":"1.0","session":{"new":false,"sessionId":"amzn1.echo-api.session.test123","application":{"applicationId":"amzn1.ask.skill.test"}},"context":{"System":{"device":{"deviceId":"test"},"user":{"id":"test"},"application":{"applicationId":"amzn1.ask.skill.test"}}},"request":{"type":"SessionEndedRequest","requestId":"req-4","timestamp":"2026-12-30T10:02:00Z","locale":"en-US","reason":"USER_INITIATED"}}
'@
Write-Host "`n== SessionEnded =="
curl.exe -sS -X POST $base -H "Content-Type: application/json" -d $ended