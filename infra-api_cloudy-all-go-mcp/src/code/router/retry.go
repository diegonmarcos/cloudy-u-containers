package router

import "context"

// CallOptions travel with one call (#2427): Read = the tool's catalogued access is read, so a sent call may be
// retried on the next url; Key = the idempotency key. The zero value (write, admin, unknown access) never re-sends.
type CallOptions struct {
	Read bool
	Key  string
}

type callOptionsKey struct{}

// WithCallOptions attaches the options to ctx.
func WithCallOptions(ctx context.Context, o CallOptions) context.Context {
	return context.WithValue(ctx, callOptionsKey{}, o)
}

func callOptions(ctx context.Context) CallOptions {
	o, _ := ctx.Value(callOptionsKey{}).(CallOptions)
	return o
}
