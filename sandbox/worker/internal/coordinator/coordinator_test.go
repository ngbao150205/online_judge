package coordinator

import (
	"context"
	"testing"

	"kltn-worker/internal/executor"
	"kltn-worker/internal/model"
	"kltn-worker/internal/router"
)

type shutdownQueue struct {
	cancel  context.CancelFunc
	deleted bool
}

func (q *shutdownQueue) Receive(context.Context) (*model.Job, *string, error) {
	q.cancel() // Simulate SIGTERM immediately after taking a job.
	receipt := "receipt"
	return &model.Job{Language: "python", SubmissionType: "PLAYGROUND"}, &receipt, nil
}

func (q *shutdownQueue) Delete(ctx context.Context, _ *string) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	q.deleted = true
	return nil
}

type shutdownPublisher struct{ published bool }

func (p *shutdownPublisher) Publish(ctx context.Context, _ model.ResultMessage) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	p.published = true
	return nil
}

type instantExecutor struct{}

func (instantExecutor) Execute(model.Job) executor.Result {
	return executor.Result{Status: model.RUN_SUCCESS}
}

func TestShutdownCompletesInFlightJob(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	queue := &shutdownQueue{cancel: cancel}
	publisher := &shutdownPublisher{}
	c := Coordinator{
		Queue:           queue,
		Router:          router.LanguageRouter{PythonExecutor: instantExecutor{}},
		ResultPublisher: publisher,
	}
	c.Start(ctx)
	if !publisher.published || !queue.deleted {
		t.Fatalf("shutdown lost in-flight result: published=%v deleted=%v", publisher.published, queue.deleted)
	}
}
