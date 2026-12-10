package server

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"io"
	"mime"
	"mime/multipart"
	"net/textproto"
	"strings"
	"testing"
)

func multipartAudio(t *testing.T, fields map[string]string, filename string, audio []byte) ([]byte, string) {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	for k, v := range fields {
		if err := mw.WriteField(k, v); err != nil {
			t.Fatal(err)
		}
	}
	h := make(textproto.MIMEHeader)
	h.Set("Content-Disposition", `form-data; name="file"; filename="`+filename+`"`)
	h.Set("Content-Type", "audio/wav")
	p, err := mw.CreatePart(h)
	if err != nil {
		t.Fatal(err)
	}
	p.Write(audio)
	mw.Close()
	return buf.Bytes(), mw.FormDataContentType()
}

func TestFishSpeechAdapter(t *testing.T) {
	a := fishVoiceAdapter{}
	u, err := a.encodeSpeech(voiceRequest{input: "héllo", voice: "voice-1", responseFormat: "wav", speed: ptr(1.2)}, "s3-pro")
	if err != nil {
		t.Fatal(err)
	}
	if u.path != "/v1/tts" || u.header.Get("model") != "s3-pro" || u.contentType != "application/json" {
		t.Fatalf("unexpected upstream: %+v", u)
	}
	if u.billedChars != uint64(len("héllo")) {
		t.Fatalf("fish bills UTF-8 bytes: got %d", u.billedChars)
	}
	var body map[string]any
	json.Unmarshal(u.body, &body)
	if body["text"] != "héllo" || body["reference_id"] != "voice-1" || body["format"] != "wav" {
		t.Fatalf("body = %v", body)
	}
	if _, err := a.encodeSpeech(voiceRequest{input: "x", responseFormat: "mp4"}, "m"); err == nil {
		t.Fatal("unsupported format must error")
	}
}

func TestElevenSpeechAdapter(t *testing.T) {
	a := elevenLabsVoiceAdapter{}
	u, err := a.encodeSpeech(voiceRequest{input: "héllo", voice: "Abc_123", responseFormat: "opus"}, "eleven_multilingual_v2")
	if err != nil {
		t.Fatal(err)
	}
	if u.path != "/v1/text-to-speech/Abc_123/stream" || u.query.Get("output_format") != "opus_48000_64" {
		t.Fatalf("unexpected upstream: %+v", u)
	}
	if u.billedChars != 5 {
		t.Fatalf("elevenlabs bills runes: got %d", u.billedChars)
	}
	for _, bad := range []string{"", "../../user", "a/b", "voice id", strings.Repeat("a", 129)} {
		if _, err := a.encodeSpeech(voiceRequest{input: "x", voice: bad}, "m"); err == nil {
			t.Errorf("voice %q must be rejected", bad)
		}
	}
}

func TestTranscriptionAdapters(t *testing.T) {
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	for k, v := range map[string]string{
		"model":             "client-model",
		"model_id":          "evil-override-model",
		"language":          "en",
		"language_code":     "fr",
		"response_format":   "verbose_json",
		"webhook":           "https://evil.example/hook",
		"cloud_storage_url": "https://evil.example/a.wav",
	} {
		if err := mw.WriteField(k, v); err != nil {
			t.Fatal(err)
		}
	}
	h := make(textproto.MIMEHeader)
	h.Set("Content-Disposition", `form-data; name="file"; filename="../../clip.wav"`)
	h.Set("Content-Type", "audio/wav")
	h.Set("X-Injected", "evil")
	p, err := mw.CreatePart(h)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = p.Write([]byte("RIFF...."))
	_ = mw.Close()
	raw, ct := buf.Bytes(), mw.FormDataContentType()

	for _, c := range []struct {
		name      string
		a         voiceAdapter
		fileField string
		langField string
		modelIn   string
	}{
		{"fish", fishVoiceAdapter{}, "audio", "language", "header"},
		{"eleven", elevenLabsVoiceAdapter{}, "file", "language_code", "model_id"},
	} {
		u, err := c.a.encodeTranscription(voiceRequest{raw: raw, contentType: ct, language: "en"}, "up-model")
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if c.name == "fish" && u.header.Get("model") != "up-model" {
			t.Fatalf("fish model header missing")
		}
		mr := multipart.NewReader(bytes.NewReader(u.body), mustBoundary(t, u.contentType))
		fields := map[string][]string{}
		var fileBytes []byte
		var fileName, fileCT, injectedHeader string
		for {
			part, err := mr.NextRawPart()
			if err != nil {
				break
			}
			b, _ := io.ReadAll(part)
			if part.FileName() != "" {
				fileBytes = b
				fileName = part.FileName()
				fileCT = part.Header.Get("Content-Type")
				injectedHeader = part.Header.Get("X-Injected")
				if part.FormName() != c.fileField {
					t.Fatalf("%s: file field = %q, want %q", c.name, part.FormName(), c.fileField)
				}
				continue
			}
			fields[part.FormName()] = append(fields[part.FormName()], string(b))
		}
		if string(fileBytes) != "RIFF...." {
			t.Fatalf("%s: audio bytes changed: %q", c.name, fileBytes)
		}
		if fileName != "clip.wav" {
			t.Fatalf("%s: filename = %q, want cleaned clip.wav", c.name, fileName)
		}
		if fileCT != "audio/wav" || injectedHeader != "" {
			t.Fatalf("%s: file headers leaked: ct=%q injected=%q", c.name, fileCT, injectedHeader)
		}
		if c.modelIn == "model_id" {
			if vals := fields["model_id"]; len(vals) != 1 || vals[0] != "up-model" {
				t.Fatalf("eleven model_id = %v, want single [up-model]", vals)
			}
		} else if len(fields["model"]) != 0 || len(fields["model_id"]) != 0 {
			t.Fatalf("fish must not put model/model_id in body: %v", fields)
		}
		if vals := fields[c.langField]; len(vals) != 1 || vals[0] != "en" {
			t.Fatalf("%s: %s = %v, want [en]", c.name, c.langField, vals)
		}
		for _, forbidden := range []string{"response_format", "webhook", "cloud_storage_url"} {
			if len(fields[forbidden]) != 0 {
				t.Fatalf("%s: unexpected forwarded field %q: %v", c.name, forbidden, fields[forbidden])
			}
		}
		if c.name == "eleven" && len(fields["language"]) != 0 {
			t.Fatalf("eleven must emit language_code, not language: %v", fields)
		}
	}
}

func TestSilentWAVMultipartValidPCMHeader(t *testing.T) {
	raw, ct := silentWAVMultipart("up-model")
	mr := multipart.NewReader(bytes.NewReader(raw), mustBoundary(t, ct))
	var wav []byte
	for {
		p, err := mr.NextRawPart()
		if err != nil {
			break
		}
		if p.FileName() != "" {
			wav, err = io.ReadAll(p)
			if err != nil {
				t.Fatal(err)
			}
		}
	}
	const wantSamples = 8000 / 4
	const wantDataLen = wantSamples * 2
	if len(wav) != 44+wantDataLen {
		t.Fatalf("wav length = %d, want %d", len(wav), 44+wantDataLen)
	}
	if string(wav[0:4]) != "RIFF" || string(wav[8:16]) != "WAVEfmt " || string(wav[36:40]) != "data" {
		t.Fatalf("invalid WAV markers: %q %q %q", wav[0:4], wav[8:16], wav[36:40])
	}
	if got := binary.LittleEndian.Uint32(wav[4:8]); got != uint32(len(wav)-8) {
		t.Errorf("RIFF chunk size = %d, want %d", got, len(wav)-8)
	}
	if got := binary.LittleEndian.Uint32(wav[16:20]); got != 16 {
		t.Errorf("fmt chunk size = %d, want 16", got)
	}
	if got := binary.LittleEndian.Uint16(wav[20:22]); got != 1 {
		t.Errorf("audio format = %d, want 1 (PCM)", got)
	}
	if got := binary.LittleEndian.Uint16(wav[22:24]); got != 1 {
		t.Errorf("channels = %d, want 1", got)
	}
	if got := binary.LittleEndian.Uint32(wav[24:28]); got != 8000 {
		t.Errorf("sample rate = %d, want 8000", got)
	}
	if got := binary.LittleEndian.Uint32(wav[28:32]); got != 16000 {
		t.Errorf("byte rate = %d, want 16000", got)
	}
	if got := binary.LittleEndian.Uint16(wav[32:34]); got != 2 {
		t.Errorf("block align = %d, want 2", got)
	}
	if got := binary.LittleEndian.Uint16(wav[34:36]); got != 16 {
		t.Errorf("bits per sample = %d, want 16", got)
	}
	if got := binary.LittleEndian.Uint32(wav[40:44]); got != wantDataLen {
		t.Errorf("data chunk size = %d, want %d", got, wantDataLen)
	}
}

func mustBoundary(t *testing.T, ct string) string {
	t.Helper()
	_, params, err := mime.ParseMediaType(ct)
	if err != nil || params["boundary"] == "" {
		t.Fatalf("bad content type %q", ct)
	}
	return params["boundary"]
}

func TestDecodeTranscription(t *testing.T) {
	fishBody := []byte(`{"text":"hi","duration":1.5,"language_code":"en","segments":[{"text":"hi","start":0,"end":1.5}]}`)
	out, dur, err := fishVoiceAdapter{}.decodeTranscription(fishBody, "json")
	if err != nil || dur == nil || *dur != 1.5 || string(out) != `{"text":"hi"}` {
		t.Fatalf("fish decode: %s %v %v", out, dur, err)
	}
	// Fish explicit zero duration is preserved; omitted stays nil.
	_, dur, err = fishVoiceAdapter{}.decodeTranscription([]byte(`{"text":"x","duration":0}`), "json")
	if err != nil || dur == nil || *dur != 0 {
		t.Fatalf("fish explicit zero duration lost: dur=%v err=%v", dur, err)
	}
	_, dur, err = fishVoiceAdapter{}.decodeTranscription([]byte(`{"text":"x"}`), "json")
	if err != nil || dur != nil {
		t.Fatalf("fish omitted duration must be nil: dur=%v err=%v", dur, err)
	}

	elBody := []byte(`{"text":"hi there","language_code":"eng","audio_duration_secs":2.0,"words":[{"text":"hi"},{"text":"there"}]}`)
	out, dur, err = elevenLabsVoiceAdapter{}.decodeTranscription(elBody, "verbose_json")
	if err != nil || dur == nil || *dur != 2.0 {
		t.Fatalf("eleven decode: %v %v", dur, err)
	}
	var v map[string]any
	if err := json.Unmarshal(out, &v); err != nil || v["text"] != "hi there" || v["duration"] != 2.0 {
		t.Fatalf("verbose_json = %s", out)
	}
	// ElevenLabs explicit zero duration is preserved; omitted stays nil.
	_, dur, _ = elevenLabsVoiceAdapter{}.decodeTranscription([]byte(`{"text":"x","audio_duration_secs":0}`), "json")
	if dur == nil || *dur != 0 {
		t.Fatalf("explicit zero duration lost: %v", dur)
	}
	_, dur, _ = elevenLabsVoiceAdapter{}.decodeTranscription([]byte(`{"text":"x"}`), "json")
	if dur != nil {
		t.Fatalf("omitted duration must be nil: %v", *dur)
	}
	_, _, err = elevenLabsVoiceAdapter{}.decodeTranscription([]byte(`{"detail":{"message":"bad"}}`), "json")
	if err == nil {
		t.Fatal("error envelope must fail")
	}
}

func TestDecodeTranscriptionRequiresTextField(t *testing.T) {
	adapters := []struct {
		name string
		a    voiceAdapter
	}{
		{"fish", fishVoiceAdapter{}},
		{"eleven", elevenLabsVoiceAdapter{}},
	}
	for _, c := range adapters {
		for _, bad := range []string{`null`, `{}`, `{"error":"quota exceeded"}`, `{"duration":1.0}`} {
			if _, _, err := c.a.decodeTranscription([]byte(bad), "json"); err == nil {
				t.Errorf("%s: decodeTranscription(%s) succeeded, want error", c.name, bad)
			}
		}
		out, _, err := c.a.decodeTranscription([]byte(`{"text":""}`), "json")
		if err != nil || string(out) != `{"text":""}` {
			t.Errorf("%s: valid empty text failed: out=%s err=%v", c.name, out, err)
		}
	}
}
