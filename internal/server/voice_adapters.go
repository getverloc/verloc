package server

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"mime"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"net/url"
	"path"
	"regexp"
	"strings"
	"unicode/utf8"
)

// Voice providers expose text-to-speech and speech-to-text with their own
// request shapes, so the gateway translates an OpenAI-shaped inbound request
// into a provider request and normalizes the provider's response back. The
// adapters only translate; admission, key rotation, failover and accounting
// stay in forwardVoice.

// voiceRequest is the parsed inbound request for /v1/audio/speech or
// /v1/audio/transcriptions.
type voiceRequest struct {
	model          string
	input          string
	voice          string
	responseFormat string
	speed          *float64
	language       string
	contentType    string
	raw            []byte
}

// voiceUpstream is a fully translated provider request.
type voiceUpstream struct {
	path        string
	query       url.Values
	header      http.Header
	body        []byte
	contentType string
	// billedChars is the provider's billing unit for speech: Fish bills
	// UTF-8 bytes, ElevenLabs bills characters.
	billedChars uint64
}

type voiceAdapter interface {
	encodeSpeech(req voiceRequest, upstreamModel string) (*voiceUpstream, error)
	encodeTranscription(req voiceRequest, upstreamModel string) (*voiceUpstream, error)
	decodeTranscription(body []byte, responseFormat string) ([]byte, *float64, error)
}

func voiceAdapterFor(apiFormat string) (voiceAdapter, error) {
	switch apiFormat {
	case "", "openai":
		return openaiVoiceAdapter{}, nil
	case "fish":
		return fishVoiceAdapter{}, nil
	case "elevenlabs":
		return elevenLabsVoiceAdapter{}, nil
	}
	return nil, errors.New("provider does not support voice endpoints")
}

type openaiVoiceAdapter struct{}

func (openaiVoiceAdapter) encodeSpeech(req voiceRequest, upstreamModel string) (*voiceUpstream, error) {
	body := map[string]any{"model": upstreamModel, "input": req.input}
	if req.voice != "" {
		body["voice"] = req.voice
	}
	if req.responseFormat != "" {
		body["response_format"] = req.responseFormat
	}
	if req.speed != nil {
		body["speed"] = *req.speed
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	return &voiceUpstream{
		path:        "/audio/speech",
		header:      http.Header{},
		body:        raw,
		contentType: "application/json",
		billedChars: uint64(utf8.RuneCountInString(req.input)),
	}, nil
}

func (openaiVoiceAdapter) encodeTranscription(req voiceRequest, upstreamModel string) (*voiceUpstream, error) {
	form, contentType, err := rebuildVoiceMultipart(req.raw, req.contentType, "model", upstreamModel, "file", "language", req.language)
	if err != nil {
		return nil, err
	}
	return &voiceUpstream{
		path:        "/audio/transcriptions",
		header:      http.Header{},
		body:        form,
		contentType: contentType,
	}, nil
}

func (openaiVoiceAdapter) decodeTranscription(body []byte, responseFormat string) ([]byte, *float64, error) {
	var r struct {
		Text     *string  `json:"text"`
		Duration *float64 `json:"duration"`
		Language string   `json:"language"`
		Segments []struct {
			Text string `json:"text"`
		} `json:"segments"`
		Error json.RawMessage `json:"error"`
	}
	if err := json.Unmarshal(body, &r); err != nil {
		return nil, nil, errors.New("invalid transcription response")
	}
	if len(r.Error) > 0 && string(r.Error) != "null" {
		return nil, nil, errors.New("upstream transcription failed")
	}
	if r.Text == nil {
		return nil, nil, errors.New("invalid transcription response")
	}
	var duration *float64
	if r.Duration != nil && !math.IsNaN(*r.Duration) && !math.IsInf(*r.Duration, 0) && *r.Duration >= 0 {
		d := *r.Duration
		duration = &d
	}
	segs := make([]string, 0, len(r.Segments))
	for _, s := range r.Segments {
		segs = append(segs, s.Text)
	}
	return normalizeTranscript(*r.Text, r.Language, duration, segs, responseFormat)
}

// elevenVoiceIDRe is deliberately strict: the id is interpolated into an
// upstream path, so anything outside this alphabet could traverse to another
// API path with the gateway's credential.
var elevenVoiceIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

// silentWAVMultipart builds a tiny silent WAV upload for an admin
// transcription test. It is generated, not user data, and never leaves the
// gateway except as the provider test request.
func silentWAVMultipart(model string) ([]byte, string) {
	const rate = 8000
	const samples = rate / 4 // 250 ms of silence
	const dataLen = samples * 2
	wav := make([]byte, 44+dataLen)
	copy(wav[0:4], "RIFF")
	binary.LittleEndian.PutUint32(wav[4:8], uint32(len(wav)-8))
	copy(wav[8:16], "WAVEfmt ")
	binary.LittleEndian.PutUint32(wav[16:20], 16)       // PCM fmt chunk size
	binary.LittleEndian.PutUint16(wav[20:22], 1)        // audio format: PCM
	binary.LittleEndian.PutUint16(wav[22:24], 1)        // channels: mono
	binary.LittleEndian.PutUint32(wav[24:28], rate)     // sample rate
	binary.LittleEndian.PutUint32(wav[28:32], rate*2)   // byte rate
	binary.LittleEndian.PutUint16(wav[32:34], 2)        // block align
	binary.LittleEndian.PutUint16(wav[34:36], 16)       // bits per sample
	copy(wav[36:40], "data")
	binary.LittleEndian.PutUint32(wav[40:44], dataLen)
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	_ = mw.WriteField("model", model)
	h := make(textproto.MIMEHeader)
	h.Set("Content-Disposition", `form-data; name="file"; filename="verloc-test.wav"`)
	h.Set("Content-Type", "audio/wav")
	p, _ := mw.CreatePart(h)
	_, _ = p.Write(wav)
	_ = mw.Close()
	return buf.Bytes(), mw.FormDataContentType()
}

func validateVoiceID(voice string) error {
	if !elevenVoiceIDRe.MatchString(voice) {
		return errors.New("voice must be 1-128 characters of letters, digits, underscore or hyphen")
	}
	return nil
}

// fishSpeechFormat maps OpenAI response_format onto Fish's audio formats.
func fishSpeechFormat(format string) (string, error) {
	switch format {
	case "", "mp3":
		return "mp3", nil
	case "wav":
		return "wav", nil
	case "pcm":
		return "pcm", nil
	case "opus":
		return "opus", nil
	}
	return "", fmt.Errorf("response_format %q is not supported by this provider", format)
}

// elevenSpeechFormat maps OpenAI response_format onto ElevenLabs
// output_format codes.
func elevenSpeechFormat(format string) (string, error) {
	switch format {
	case "", "mp3":
		return "mp3_44100_128", nil
	case "opus":
		return "opus_48000_64", nil
	case "wav":
		return "wav_44100", nil
	case "pcm":
		return "pcm_44100", nil
	}
	return "", fmt.Errorf("response_format %q is not supported by this provider", format)
}

type fishVoiceAdapter struct{}

func (fishVoiceAdapter) encodeSpeech(req voiceRequest, upstreamModel string) (*voiceUpstream, error) {
	format, err := fishSpeechFormat(req.responseFormat)
	if err != nil {
		return nil, err
	}
	body := map[string]any{"text": req.input, "format": format}
	if req.voice != "" {
		body["reference_id"] = req.voice
	}
	if req.speed != nil {
		body["prosody"] = map[string]any{"speed": *req.speed}
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	h := http.Header{}
	h.Set("model", upstreamModel)
	return &voiceUpstream{path: "/v1/tts", header: h, body: raw, contentType: "application/json", billedChars: uint64(len(req.input))}, nil
}

func (fishVoiceAdapter) encodeTranscription(req voiceRequest, upstreamModel string) (*voiceUpstream, error) {
	form, contentType, err := rebuildVoiceMultipart(req.raw, req.contentType, "", "", "audio", "language", req.language)
	if err != nil {
		return nil, err
	}
	h := http.Header{}
	h.Set("model", upstreamModel)
	return &voiceUpstream{path: "/v1/asr", header: h, body: form, contentType: contentType}, nil
}

func (fishVoiceAdapter) decodeTranscription(body []byte, responseFormat string) ([]byte, *float64, error) {
	var r struct {
		Text     *string  `json:"text"`
		Duration *float64 `json:"duration"`
		Language string   `json:"language_code"`
		Segments []struct {
			Text string `json:"text"`
		} `json:"segments"`
		Status *int `json:"status"`
	}
	if err := json.Unmarshal(body, &r); err != nil {
		return nil, nil, errors.New("invalid transcription response")
	}
	if r.Status != nil && *r.Status >= 400 {
		return nil, nil, errors.New("upstream transcription failed")
	}
	if r.Text == nil {
		return nil, nil, errors.New("invalid transcription response")
	}
	var duration *float64
	if r.Duration != nil && !math.IsNaN(*r.Duration) && !math.IsInf(*r.Duration, 0) && *r.Duration >= 0 {
		d := *r.Duration
		duration = &d
	}
	segs := make([]string, 0, len(r.Segments))
	for _, s := range r.Segments {
		segs = append(segs, s.Text)
	}
	return normalizeTranscript(*r.Text, r.Language, duration, segs, responseFormat)
}

type elevenLabsVoiceAdapter struct{}

func (elevenLabsVoiceAdapter) encodeSpeech(req voiceRequest, upstreamModel string) (*voiceUpstream, error) {
	if err := validateVoiceID(req.voice); err != nil {
		return nil, err
	}
	format, err := elevenSpeechFormat(req.responseFormat)
	if err != nil {
		return nil, err
	}
	body, err := json.Marshal(map[string]any{"text": req.input, "model_id": upstreamModel})
	if err != nil {
		return nil, err
	}
	return &voiceUpstream{
		path:        "/v1/text-to-speech/" + url.PathEscape(req.voice) + "/stream",
		query:       url.Values{"output_format": []string{format}},
		header:      http.Header{},
		body:        body,
		contentType: "application/json",
		billedChars: uint64(utf8.RuneCountInString(req.input)),
	}, nil
}

func (elevenLabsVoiceAdapter) encodeTranscription(req voiceRequest, upstreamModel string) (*voiceUpstream, error) {
	form, contentType, err := rebuildVoiceMultipart(req.raw, req.contentType, "model_id", upstreamModel, "file", "language_code", req.language)
	if err != nil {
		return nil, err
	}
	return &voiceUpstream{path: "/v1/speech-to-text", header: http.Header{}, body: form, contentType: contentType}, nil
}

func (elevenLabsVoiceAdapter) decodeTranscription(body []byte, responseFormat string) ([]byte, *float64, error) {
	var r struct {
		Text          *string  `json:"text"`
		LanguageCode  string   `json:"language_code"`
		AudioDuration *float64 `json:"audio_duration_secs"`
		Words         []struct {
			Text string `json:"text"`
		} `json:"words"`
		Detail json.RawMessage `json:"detail"`
	}
	if err := json.Unmarshal(body, &r); err != nil {
		return nil, nil, errors.New("invalid transcription response")
	}
	if len(r.Detail) > 0 && string(r.Detail) != "null" {
		return nil, nil, errors.New("upstream transcription failed")
	}
	if r.Text == nil {
		return nil, nil, errors.New("invalid transcription response")
	}
	var duration *float64
	if r.AudioDuration != nil && !math.IsNaN(*r.AudioDuration) && !math.IsInf(*r.AudioDuration, 0) && *r.AudioDuration >= 0 {
		d := *r.AudioDuration
		duration = &d
	}
	segs := make([]string, 0, len(r.Words))
	for _, w := range r.Words {
		segs = append(segs, w.Text)
	}
	return normalizeTranscript(*r.Text, r.LanguageCode, duration, segs, responseFormat)
}

// normalizeTranscript renders the provider transcript in the OpenAI
// response_format the client asked for. Only the text and the reported
// duration are guaranteed; richer shapes degrade to text segments.
func normalizeTranscript(text, language string, duration *float64, segments []string, responseFormat string) ([]byte, *float64, error) {
	switch responseFormat {
	case "text":
		return []byte(text), duration, nil
	case "", "json":
		out, err := json.Marshal(map[string]any{"text": text})
		return out, duration, err
	case "verbose_json":
		payload := map[string]any{"task": "transcribe", "text": text}
		if language != "" {
			payload["language"] = language
		}
		if duration != nil {
			payload["duration"] = *duration
		}
		if len(segments) > 0 {
			payload["segments"] = segments
		}
		out, err := json.Marshal(payload)
		return out, duration, err
	}
	return nil, nil, fmt.Errorf("response_format %q is not supported", responseFormat)
}

// rebuildVoiceMultipart constructs a clean allowlisted upstream multipart form:
// only modelField (when non-empty), languageField (when non-empty and language
// is set), and the single uploaded audio file renamed to fileField are emitted.
// Arbitrary client fields and MIME headers are stripped.
func rebuildVoiceMultipart(raw []byte, contentType, modelField, modelValue, fileField, languageField, language string) ([]byte, string, error) {
	_, params, err := mime.ParseMediaType(contentType)
	if err != nil || params["boundary"] == "" {
		return nil, "", errors.New("invalid multipart content type")
	}
	mr := multipart.NewReader(bytes.NewReader(raw), params["boundary"])
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	if modelField != "" {
		if err := mw.WriteField(modelField, modelValue); err != nil {
			return nil, "", err
		}
	}
	if languageField != "" && language != "" {
		if err := mw.WriteField(languageField, language); err != nil {
			return nil, "", err
		}
	}
	seenFile := false
	parts := 0
	for {
		part, err := mr.NextRawPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, "", errors.New("malformed multipart form")
		}
		parts++
		if parts > 64 {
			return nil, "", errors.New("too many multipart parts")
		}
		if part.FileName() == "" {
			// Strict allowlist: ignore all non-file form fields from the client.
			continue
		}
		if seenFile {
			return nil, "", errors.New("exactly one audio file is allowed")
		}
		seenFile = true
		dst, err := mw.CreatePart(renamePart(part.Header, fileField))
		if err != nil {
			return nil, "", err
		}
		if _, err := io.Copy(dst, part); err != nil {
			return nil, "", err
		}
	}
	if !seenFile {
		return nil, "", errors.New("an audio file is required")
	}
	if err := mw.Close(); err != nil {
		return nil, "", err
	}
	return buf.Bytes(), mw.FormDataContentType(), nil
}

// sanitizeUploadFilename strips path components, control characters, and quotes
// from a client-supplied upload filename, falling back to "audio".
func sanitizeUploadFilename(raw string) string {
	normalized := strings.ReplaceAll(raw, "\\", "/")
	base := path.Base(normalized)
	var b strings.Builder
	b.Grow(len(base))
	for _, r := range base {
		if r < 0x20 || r == 0x7f || r == '"' || r == '\'' || r == ';' {
			continue
		}
		b.WriteRune(r)
	}
	clean := strings.TrimSpace(b.String())
	if clean == "" || clean == "." || clean == ".." {
		return "audio"
	}
	return clean
}

// renamePart builds a clean MIME header for the uploaded file part containing
// only a sanitized Content-Disposition and a validated Content-Type.
func renamePart(src textproto.MIMEHeader, name string) textproto.MIMEHeader {
	dst := textproto.MIMEHeader{}
	_, params, _ := mime.ParseMediaType(src.Get("Content-Disposition"))
	filename := sanitizeUploadFilename(params["filename"])
	dst.Set("Content-Disposition", fmt.Sprintf(`form-data; name=%q; filename=%q`, name, filename))
	ct := "application/octet-stream"
	if rawCT := strings.TrimSpace(src.Get("Content-Type")); rawCT != "" {
		if mediaType, _, err := mime.ParseMediaType(rawCT); err == nil && mediaType != "" {
			ct = mediaType
		}
	}
	dst.Set("Content-Type", ct)
	return dst
}
