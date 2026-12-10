package server

import (
	"fmt"
	"math"
	"math/big"
	"strconv"
)

// voicePriceStrings formats the optional voice rates into a snapshot.
// A nil rate stays absent (unknown); zero is preserved as an explicit free rate.
func voicePriceStrings(perMillionChars, perSecond *float64) (string, string) {
	format := func(v *float64) string {
		if v == nil || !finitePrice(*v) {
			return ""
		}
		return strconv.FormatFloat(*v, 'f', -1, 64)
	}
	return format(perMillionChars), format(perSecond)
}

// voiceCost prices an audio request. Billed characters are exact (client text
// for speech, provider duration for transcription); a nil audio duration or
// missing rate keeps cost unknown rather than guessing zero.
func (s *MediaPriceSnapshot) voiceCost(operation string, billedChars uint64, audioSeconds *float64) (float64, bool, string) {
	var rate string
	switch operation {
	case "speech":
		rate = s.PerMillionChars
	case "transcription":
		rate = s.PerSecond
	default:
		return 0, false, "unknown"
	}
	if rate == "" {
		return 0, false, "unknown"
	}
	r, ok := decimalRate(rate)
	if !ok {
		return 0, false, "unknown"
	}
	var units *big.Rat
	switch operation {
	case "speech":
		if billedChars == 0 {
			return 0, true, "calculated"
		}
		units = new(big.Rat).SetInt(new(big.Int).SetUint64(billedChars))
		units.Quo(units, big.NewRat(1_000_000, 1))
	case "transcription":
		if audioSeconds == nil {
			return 0, false, "unknown"
		}
		if math.IsNaN(*audioSeconds) || math.IsInf(*audioSeconds, 0) || *audioSeconds < 0 {
			return 0, false, "unknown"
		}
		if *audioSeconds == 0 {
			return 0, true, "calculated"
		}
		units = new(big.Rat)
		if _, ok := units.SetString(strconv.FormatFloat(*audioSeconds, 'f', -1, 64)); !ok {
			return 0, false, "unknown"
		}
	}
	r.Mul(r, units)
	f, _ := r.Float64()
	if math.IsNaN(f) || math.IsInf(f, 0) || f < 0 {
		return 0, false, "unknown"
	}
	return f, true, "calculated"
}

// validateVoicePricing rejects poisoned or absurd voice rates.
func validateVoicePricing(perMillionChars, perSecond *float64) error {
	for name, v := range map[string]*float64{"per-million-characters": perMillionChars, "per-audio-second": perSecond} {
		if v != nil && (!finitePrice(*v) || *v < 0 || *v > 1e9) {
			return fmt.Errorf("voice %s pricing must be between 0 and 1000000000 USD", name)
		}
	}
	return nil
}
