package server

import (
	"encoding/json"
	"errors"
	"time"
)

// ---------------------------------------------------------------------------
// Response translation: chat.completion → Responses "response" object
//
// The shape mirrors the documented create-response schema: a typed object with
// a flat output array of Items (reasoning / message / function_call), a
// convenience output_text, and usage under input/output token names.
// ---------------------------------------------------------------------------

type responsesIncompleteDetail struct {
	Reason string `json:"reason"`
}

type responsesInputTokensDetails struct {
	CachedTokens uint64 `json:"cached_tokens"`
}

type responsesOutputTokensDetails struct {
	ReasoningTokens int `json:"reasoning_tokens"`
}

type responsesUsageOut struct {
	InputTokens         uint64                       `json:"input_tokens"`
	InputTokensDetails  responsesInputTokensDetails  `json:"input_tokens_details"`
	OutputTokens        uint64                       `json:"output_tokens"`
	OutputTokensDetails responsesOutputTokensDetails `json:"output_tokens_details"`
	TotalTokens         uint64                       `json:"total_tokens"`
}

type responsesSummaryTextOut struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type responsesReasoningOut struct {
	Type    string                    `json:"type"`
	ID      string                    `json:"id"`
	Status  string                    `json:"status"`
	Summary []responsesSummaryTextOut `json:"summary"`
}

type responsesOutputTextOut struct {
	Type        string     `json:"type"`
	Text        string     `json:"text"`
	Annotations []struct{} `json:"annotations"`
	Logprobs    []struct{} `json:"logprobs"`
}

type responsesRefusalOut struct {
	Type    string `json:"type"`
	Refusal string `json:"refusal"`
}

type responsesMessageOut struct {
	Type    string `json:"type"`
	ID      string `json:"id"`
	Status  string `json:"status"`
	Role    string `json:"role"`
	Content []any  `json:"content"`
}

type responsesFunctionCallOut struct {
	Type      string `json:"type"`
	ID        string `json:"id"`
	Status    string `json:"status"`
	CallID    string `json:"call_id"`
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

type responsesTextFormatOut struct {
	Type string `json:"type"`
}

type responsesTextConfigOut struct {
	Format responsesTextFormatOut `json:"format"`
}

type responsesObjectOut struct {
	ID                 string                     `json:"id"`
	Object             string                     `json:"object"`
	CreatedAt          int64                      `json:"created_at"`
	Status             string                     `json:"status"`
	Error              *struct{}                  `json:"error"`
	IncompleteDetails  *responsesIncompleteDetail `json:"incomplete_details"`
	Instructions       *string                    `json:"instructions"`
	MaxOutputTokens    *uint64                    `json:"max_output_tokens"`
	Model              string                     `json:"model"`
	Output             []any                      `json:"output"`
	OutputText         string                     `json:"output_text"`
	ParallelToolCalls  bool                       `json:"parallel_tool_calls"`
	PreviousResponseID *string                    `json:"previous_response_id"`
	Store              bool                       `json:"store"`
	Temperature        float64                    `json:"temperature"`
	Text               responsesTextConfigOut     `json:"text"`
	ToolChoice         string                     `json:"tool_choice"`
	Tools              []struct{}                 `json:"tools"`
	TopP               float64                    `json:"top_p"`
	Truncation         string                     `json:"truncation"`
	Metadata           struct{}                   `json:"metadata"`
	Usage              *responsesUsageOut         `json:"usage,omitempty"`
}

var (
	emptyJSONStructSlice      = []struct{}{}
	incompleteMaxOutputTokens = &responsesIncompleteDetail{Reason: "max_output_tokens"}
	incompleteContentFilter   = &responsesIncompleteDetail{Reason: "content_filter"}
	defaultResponsesTextCfg   = responsesTextConfigOut{Format: responsesTextFormatOut{Type: "text"}}
)

// responsesStatus maps a chat finish_reason onto the Responses status field.
func responsesStatus(finish *string) string {
	if finish == nil {
		return "completed"
	}
	switch *finish {
	case "length", "content_filter":
		return "incomplete"
	}
	return "completed"
}

// responsesFinishDetail fills incomplete_details when status is incomplete.
func responsesFinishDetail(finish *string) *responsesIncompleteDetail {
	if finish == nil {
		return nil
	}
	switch *finish {
	case "length":
		return incompleteMaxOutputTokens
	case "content_filter":
		return incompleteContentFilter
	}
	return nil
}

// responsesUsage converts chat token counts to the Responses naming. A nil
// result means usage was not reported: unknown must never be rendered as zero.
func responsesUsage(in, out, cache uint64, known bool) *responsesUsageOut {
	if !known {
		return nil
	}
	return &responsesUsageOut{
		InputTokens:        in,
		InputTokensDetails: responsesInputTokensDetails{CachedTokens: cache},
		OutputTokens:       out,
		TotalTokens:        in + out,
	}
}

// openAIToResponses converts a complete chat-completions body into a Responses
// object. model is the agent-facing model id, not the upstream one.
func openAIToResponses(body []byte, model string) ([]byte, error) {
	var resp openAICompletionResp
	if err := json.Unmarshal(body, &resp); err != nil {
		return nil, errors.New("invalid upstream response")
	}
	if len(resp.Choices) == 0 {
		return nil, errors.New("upstream response has no choices")
	}
	choice := &resp.Choices[0]
	msg := &choice.Message

	output := make([]any, 0, 2+len(msg.ToolCalls))
	// Reasoning first, matching the documented item order.
	reasoning := msg.Reason
	if reasoning == "" {
		reasoning = msg.Reason2
	}
	if reasoning != "" {
		output = append(output, responsesReasoningOut{
			Type:    "reasoning",
			ID:      "rs_" + randomUUID(),
			Status:  "completed",
			Summary: []responsesSummaryTextOut{{Type: "summary_text", Text: reasoning}},
		})
	}
	text := responsesTextOf(msg.Content, msg.Refusal)
	// A tool-call-only turn has no message item, matching chat.
	if text != "" || len(msg.ToolCalls) == 0 {
		var content []any
		if msg.Refusal != "" && text == msg.Refusal {
			content = []any{responsesRefusalOut{Type: "refusal", Refusal: msg.Refusal}}
		} else {
			content = []any{responsesOutputTextOut{
				Type:        "output_text",
				Text:        text,
				Annotations: emptyJSONStructSlice,
				Logprobs:    emptyJSONStructSlice,
			}}
		}
		output = append(output, responsesMessageOut{
			Type:    "message",
			ID:      "msg_" + randomUUID(),
			Status:  "completed",
			Role:    "assistant",
			Content: content,
		})
	}
	for _, tc := range msg.ToolCalls {
		args := tc.Function.Arguments
		if args == "" {
			args = "{}"
		}
		output = append(output, responsesFunctionCallOut{
			Type:      "function_call",
			ID:        "fc_" + randomUUID(),
			Status:    "completed",
			CallID:    tc.ID,
			Name:      tc.Function.Name,
			Arguments: args,
		})
	}

	created := resp.Created
	if created == 0 {
		created = time.Now().Unix()
	}
	out := responsesObjectOut{
		ID:                "resp_" + resp.ID,
		Object:            "response",
		CreatedAt:         created,
		Status:            responsesStatus(choice.FinishReason),
		IncompleteDetails: responsesFinishDetail(choice.FinishReason),
		Model:             model,
		Output:            output,
		OutputText:        text,
		// The gateway keeps no server-side response state, so these are
		// reported honestly rather than echoed from the request.
		ParallelToolCalls: true,
		Store:             false,
		Temperature:       1.0,
		Text:              defaultResponsesTextCfg,
		ToolChoice:        "auto",
		Tools:             emptyJSONStructSlice,
		TopP:              1.0,
		Truncation:        "disabled",
	}
	if resp.Usage != nil {
		out.Usage = responsesUsage(
			resp.Usage.PromptTokens,
			resp.Usage.CompletionTokens,
			resp.Usage.PromptTokensDetails.CachedTokens,
			true,
		)
	}
	return json.Marshal(&out)
}

// responsesTextOf flattens a chat message content value (string or part array)
// into plain text, falling back to the refusal field.
func responsesTextOf(content json.RawMessage, refusal string) string {
	var text string
	switch firstJSONByte(content) {
	case '"':
		text, _ = unmarshalJSONString(content)
	case '[':
		var parts []struct {
			Type    string `json:"type"`
			Text    string `json:"text"`
			Refusal string `json:"refusal"`
		}
		if json.Unmarshal(content, &parts) == nil {
			var acc textAccumulator
			for _, p := range parts {
				if p.Text != "" {
					acc.add(p.Text)
				} else if p.Refusal != "" {
					acc.add(p.Refusal)
				}
			}
			text = acc.string()
		}
	}
	if text == "" && refusal != "" {
		return refusal
	}
	return text
}

// responsesErrorEnvelope is the error body Responses clients expect. It keeps
// the gateway's shape (an error object with message/type) but is written by
// the adapter so a Responses caller never receives a stray chat-era envelope.
func responsesErrorEnvelope(status int, message string) map[string]any {
	return map[string]any{
		"error": map[string]any{
			"message": message,
			"type":    responsesErrorType(status),
			"param":   nil,
			"code":    nil,
		},
	}
}

func responsesErrorType(status int) string {
	switch {
	case status == 400:
		return "invalid_request_error"
	case status == 401:
		return "authentication_error"
	case status == 403:
		return "permission_error"
	case status == 404:
		return "not_found_error"
	case status == 429:
		return "rate_limit_error"
	case status >= 500:
		return "server_error"
	}
	return "invalid_request_error"
}
