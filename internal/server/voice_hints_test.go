package server

import "testing"

func TestVoiceKindHints(t *testing.T) {
	cases := map[string]string{
		"text-to-speech": "speech",
		"Text to Speech": "speech",
		"tts":            "speech",
		"speech":         "speech",
		"speech-to-text": "transcription",
		"automatic-speech-recognition": "transcription",
		"asr":            "transcription",
		"music":          "",
		"dubbing":        "",
		"voice-changer":  "",
	}
	for raw, want := range cases {
		if got := voiceKind(raw); got != want {
			t.Errorf("voiceKind(%q)=%q want %q", raw, got, want)
		}
	}
	if ops := operationsForKind("speech"); len(ops) != 1 || ops[0] != "speech" {
		t.Errorf("operationsForKind(speech)=%v", ops)
	}
	if ops := operationsForKind("transcription"); len(ops) != 1 || ops[0] != "transcription" {
		t.Errorf("operationsForKind(transcription)=%v", ops)
	}
}
