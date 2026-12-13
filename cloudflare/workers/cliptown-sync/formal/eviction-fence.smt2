; MODEL_ONLY. Serialized local write transaction and trusted provider facts.
; A preview is not authority. Current row generation is monotonic; pin and
; pending-write changes advance it. Retention commitments must survive commit.
; No production crypto, storage, concurrency or recoverability refinement.
(set-logic QF_LIA)
(declare-const g Int)
(declare-const preview Int)
(declare-const changes Int)
(declare-const seq Int)
(declare-const receipt_seq Int)
(declare-const now Int)
(declare-const d1_until Int)
(declare-const neon_until Int)
(declare-const pinned Bool)
(declare-const pending Bool)
(declare-const lock_held Bool)
(declare-const binding Bool)
(declare-const signatures Bool)
(declare-const holds Bool)
(declare-const recoverable Bool)
(assert (and (>= g 0) (>= preview 0) (>= changes 0) (= g (+ preview changes)) (> seq 0) (> receipt_seq 0) (>= now 0)))
(define-fun prerequisites () Bool
  (and lock_held binding signatures holds recoverable
       (= seq receipt_seq) (> d1_until now) (> neon_until now)))
(define-fun admit () Bool
  (and prerequisites (= preview g) (not pinned) (not pending)))
; No accepted deletion with stale preview, stale revision, pin or pending write.
(push) (assert admit) (assert (distinct preview g)) (check-sat) (pop)
(push) (assert admit) (assert (distinct seq receipt_seq)) (check-sat) (pop)
(push) (assert admit) (assert pinned) (check-sat) (pop)
(push) (assert admit) (assert pending) (check-sat) (pop)
; Both retention horizons must be current, with independent recoverability.
(push) (assert admit) (assert (or (<= d1_until now) (<= neon_until now))) (check-sat) (pop)
(push) (assert admit) (assert (or (not lock_held) (not binding) (not signatures) (not holds) (not recoverable))) (check-sat) (pop)
; A successful local mutation advances generation: old preview denied even
; when payload revision and pin are restored (abstract ABA control).
(push) (assert (> changes 0)) (assert (= seq receipt_seq)) (assert admit) (check-sat) (pop)
; Feasibility and deliberately weakened guards (counterexamples expected).
(push) (assert admit) (check-sat) (pop)
(push) (assert prerequisites) (assert (not pinned)) (assert (not pending)) (assert (< preview g)) (check-sat) (pop)
(push) (assert prerequisites) (assert (= preview g)) (assert pinned) (assert (not pending)) (check-sat) (pop)
(push) (assert prerequisites) (assert (= preview g)) (assert (not pinned)) (assert pending) (check-sat) (pop)
(push) (assert lock_held) (assert signatures) (assert binding) (assert (= seq receipt_seq)) (assert (not holds)) (check-sat) (pop)
