<?php

namespace App\Http\Controllers;

use App\Models\Application;
use App\Models\Challan;
use App\Models\ChallanItem;
use App\Models\FeeType;
use App\Models\Setting;
use App\Models\Payment;
use App\Models\Program;
use App\Models\User;
use Illuminate\Validation\Rule;
use App\Models\AuditLog;
use App\Services\ChallanService;
use Barryvdh\DomPDF\Facade\Pdf;
use Illuminate\Http\Request;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Storage;

class ChallanController extends Controller
{
    public function __construct(
        private ChallanService $challanService
    ) {}

    // ── College admin: list all challans ──────────────────────────
    // GET /api/challans
    public function index(Request $request)
    {
        $query = Challan::with(['student', 'application.program', 'program']);

        if ($request->filled('status')) {
            $query->where('status', $request->status);
        }

        if ($request->filled('challan_type')) {
            $query->where('challan_type', $request->challan_type);
        }

        if ($request->filled('student_id')) {
            $query->where('student_id', $request->student_id);
        }

        // Search box: challan no, title (e.g. "Hostel"), student name or CNIC.
        if ($request->filled('search')) {
            $s = str_replace(['%', '_'], ['\%', '\_'], $request->search);
            $query->where(function ($q) use ($s) {
                $q->where('challan_no', 'like', "%{$s}%")
                  ->orWhere('title', 'like', "%{$s}%")
                  ->orWhereHas('student', fn ($u) => $u->where('name', 'like', "%{$s}%")->orWhere('cnic_no', 'like', "%{$s}%"));
            });
        }

        // return response()->json($query->latest()->paginate(15));

        $sortable = ['challan_no', 'challan_type', 'total_amount', 'status', 'issue_date', 'due_date', 'created_at'];
        $sortBy   = in_array($request->sort_by, $sortable) ? $request->sort_by : 'created_at';
        $sortDir  = $request->sort_dir === 'asc' ? 'asc' : 'desc';

        $perPage = min(max((int) ($request->per_page ?? 15), 1), 1000);

        return response()->json($query->orderBy($sortBy, $sortDir)->paginate($perPage));
    }

    // ── Student: their own challans ───────────────────────────────
    // GET /api/challans/my
    public function myChallans(Request $request)
    {
        $challans = Challan::with(['application.program', 'program', 'payments'])
            ->where('student_id', $request->user()->id)
            ->latest()
            ->paginate(15);

        return response()->json($challans);
    }

    // ── Student: services they can request (Settings -> Fee Types with an amount) ──
    // GET /api/challans/services
    public function services(Request $request)
    {
        $pending = Challan::where('student_id', $request->user()->id)
            ->where('status', 'unpaid')
            ->pluck('id', 'challan_type');   // slug => id of an unpaid challan for it

        $services = FeeType::where('is_active', true)->whereNotNull('service_amount')
            ->orderBy('sort_order')->orderBy('name')->get()
            ->map(fn ($t) => [
                'slug'               => $t->slug,
                'name'               => $t->name,
                'amount'             => (float) $t->service_amount,
                'unpaid_challan_id'  => $pending[$t->slug] ?? null,
            ])->values();

        return response()->json(['services' => $services]);
    }

    // ── Student: make a challan for one service ──────────────────
    // POST /api/challans/request  { fee_type: "transcript" }
    // An unpaid challan for the same service is returned instead of making a second one.
    public function requestService(Request $request)
    {
        $student   = $request->user();
        $collegeId = app('current_college')->id;

        $request->validate([
            'fee_type' => ['required', 'string', Rule::exists('fee_types', 'slug')
                ->where('college_id', $collegeId)->where('is_active', true)->whereNotNull('service_amount')],
        ], [
            'fee_type.exists' => 'This service cannot be requested.',
        ]);

        $type = FeeType::where('slug', $request->fee_type)->firstOrFail();

        $existing = Challan::where('student_id', $student->id)
            ->where('challan_type', $type->slug)->where('status', 'unpaid')->first();
        if ($existing) {
            return response()->json([
                'message' => "You already have an unpaid {$type->name} challan.",
                'challan' => $existing,
            ]);
        }

        // Print the student's program when they have an approved application (optional).
        $programId = Application::where('student_id', $student->id)->where('status', 'approved')
            ->latest()->value('program_id');

        $days = (int) (Setting::where('key', 'service_challan_due_days')->value('value') ?: 7);

        $challan = DB::transaction(function () use ($student, $type, $programId, $days) {
            $challan = $this->challanService->generateForStudent(
                student:     $student,
                programId:   $programId,
                feeTypes:    [],
                semesterNo:  null,
                dueDate:     Carbon::today()->addDays(max(1, $days)),
                title:       $type->name . ' Fee',
                extraItems:  [['label' => $type->name, 'amount' => (float) $type->service_amount]],
                challanType: $type->slug,
            );

            AuditLog::record('challan.requested', $challan, [
                'challan_no' => $challan->challan_no,
                'service'    => $type->slug,
                'amount'     => (float) $type->service_amount,
            ]);

            return $challan;
        });

        return response()->json([
            'message' => 'Challan generated.',
            'challan' => $challan,
        ], 201);
    }

    // ── College admin: view single challan ────────────────────────
    // GET /api/challans/{challan}
    public function show(Challan $challan)
    {
        // Refresh the late fee (if the college's policy applies) before returning.
        // Idempotent + self-healing — safe on every view.
        $this->challanService->applyLateFee($challan);

        $challan->load(['items', 'student', 'application.program', 'program', 'payments.recordedBy', 'parent:id,challan_no']);

        return response()->json(array_merge($challan->toArray(), [
            'installment_set'  => $challan->installmentSet(),
            'max_installments' => $this->maxInstallments(),
        ]));
    }

    // Most parts a challan may be split into (Settings -> Fees & Challans). 1 = installments off.
    private function maxInstallments(): int
    {
        return max(1, min(12, (int) (Setting::where('key', 'max_installments')->value('value') ?? 3)));
    }

    // ── Split a challan into installments ─────────────────────────
    // POST /api/challans/{challan}/split
    // installments: [{ amount, due_date }, ...] in order, adding up to the total without the late fee.
    public function split(Request $request, Challan $challan)
    {
        $max = $this->maxInstallments();
        if ($max < 2) {
            return response()->json(['message' => 'Installments are switched off. Turn them on in Settings -> Fees & Challans.'], 422);
        }
        if (!in_array($challan->status, ['unpaid', 'overdue'], true)) {
            return response()->json(['message' => "Only an unpaid challan can be split. This one is {$challan->status}."], 422);
        }
        if ($challan->parent_challan_id) {
            return response()->json(['message' => 'This challan is already an installment and cannot be split again.'], 422);
        }
        if ($challan->payments()->where('slip_status', 'pending')->exists()) {
            return response()->json(['message' => 'A payment slip on this challan is waiting for review. Approve or reject it first.'], 422);
        }

        $base = (float) $challan->items()->where('type', '!=', 'late_fee')->sum('amount');
        if ($base <= 0) {
            return response()->json(['message' => 'This challan has no amount to split.'], 422);
        }

        $request->validate([
            'installments'            => "required|array|min:2|max:{$max}",
            'installments.*.amount'   => 'required|numeric|min:1',
            'installments.*.due_date' => 'required|date|after_or_equal:today',
        ], [
            'installments.max' => "At most {$max} installments are allowed (Settings -> Fees & Challans).",
        ]);

        $parts = array_values($request->input('installments'));
        $sum   = round(array_sum(array_map(fn ($p) => (float) $p['amount'], $parts)), 2);
        if (abs($sum - $base) > 0.009) {
            return response()->json(['message' => 'The installments add up to Rs. ' . number_format($sum, 2)
                . ' but the challan is Rs. ' . number_format($base, 2) . '.',
                'errors' => ['installments' => ['The amounts must add up to the challan total.']]], 422);
        }
        foreach ($parts as $i => $p) {
            if ($i > 0 && Carbon::parse($p['due_date'])->lt(Carbon::parse($parts[$i - 1]['due_date']))) {
                return response()->json(['message' => 'Each installment must be due on or after the one before it.',
                    'errors' => ["installments.{$i}.due_date" => ['Must be on or after the previous due date.']]], 422);
            }
        }

        $created = DB::transaction(function () use ($challan, $parts) {
            $created = $this->challanService->splitIntoInstallments($challan, $parts);
            AuditLog::record('challan.split', $challan, [
                'challan_no'   => $challan->challan_no,
                'installments' => $created->map(fn ($c) => ['challan_no' => $c->challan_no, 'amount' => (float) $c->total_amount,
                                                            'due_date' => $c->due_date->toDateString()])->all(),
            ]);
            return $created;
        });

        return response()->json([
            'message'      => 'Challan split into ' . $created->count() . ' installments.',
            'installments' => $created->map(fn ($c) => $c->only(['id', 'challan_no', 'installment_no', 'total_amount', 'due_date']))->values(),
        ], 201);
    }

    // ── College admin: manually generate a challan by scope ────
    // POST /api/challans
    public function store(Request $request)
    {
        // No application_id = a challan for any student (hostel, transcript, exam, fines ...).
        if (!$request->filled('application_id')) {
            return $this->storeForStudent($request);
        }

        $request->validate([
            'application_id' => 'required|exists:applications,id',
            'scope'          => 'required|in:semester,year,program',
            'semester_no'    => 'nullable|integer|min:1|max:20',
            'semester_nos'   => 'nullable|array',
            'semester_nos.*' => 'integer|min:1|max:20',
            'due_date'       => 'required|date|after:today',
            'title'          => 'nullable|string|max:255',
            'installment_no' => 'nullable|integer|min:1|max:50',
        ]);

        $application = Application::findOrFail($request->application_id);

        if ($application->status !== 'approved') {
            return response()->json([
                'message' => 'Challan can only be generated for approved applications.',
            ], 422);
        }

        // For a single-semester challan, semester_no is required.
        if ($request->scope === 'semester' && !$request->filled('semester_no')) {
            return response()->json([
                'message' => 'semester_no is required for a semester challan.',
            ], 422);
        }

        $challan = $this->challanService->generateForScope(
            application:   $application,
            scope:         $request->scope,
            semesterNo:    $request->semester_no,
            dueDate:       Carbon::parse($request->due_date),
            semesterNos:   $request->semester_nos ?? [],
            title:         $request->title,
            installmentNo: $request->installment_no,
        );

        AuditLog::record('challan.generated', $challan, [
            'challan_no' => $challan->challan_no,
            'scope'      => $request->scope,
        ]);

        return response()->json([
            'message' => 'Challan generated successfully.',
            'challan' => $challan->load('items', 'application.program', 'program', 'student'),
        ], 201);
    }

    // POST /api/challans without application_id. Same route and privilege (challans.store).
    private function storeForStudent(Request $request)
    {
        $collegeId = app('current_college')->id;

        $request->validate([
            'student_id'     => ['required', 'integer', Rule::exists('users', 'id')
                                    ->where('college_id', $collegeId)->where('user_type', 'student')],
            'program_id'     => ['nullable', 'integer', Rule::exists('programs', 'id')->where('college_id', $collegeId)],
            'fee_types'      => 'nullable|array',
            'fee_types.*'    => ['string', Rule::exists('fee_types', 'slug')->where('college_id', $collegeId)->where('is_active', true)],
            'semester_no'    => 'nullable|integer|min:1|max:20',
            'items'          => 'nullable|array|max:20',
            'items.*.label'  => 'required|string|max:255',
            'items.*.amount' => 'required|numeric|min:1',
            'due_date'       => 'required|date|after:today',
            'title'          => 'nullable|string|max:255',
            'candidate_type' => 'nullable|in:regular,private',
            'exam_type'      => 'nullable|in:regular,failure',
        ]);

        $feeTypes = array_values(array_unique($request->input('fee_types', [])));
        if (!$feeTypes && !$request->input('items')) {
            return response()->json([
                'message' => 'Choose at least one fee type or add an item.',
                'errors'  => ['fee_types' => ['Choose at least one fee type or add an item.']],
            ], 422);
        }
        if ($feeTypes && !$request->filled('program_id')) {
            return response()->json([
                'message' => 'Choose the program whose fees to bill.',
                'errors'  => ['program_id' => ['Choose the program whose fees to bill.']],
            ], 422);
        }
        if ($request->filled('program_id') && $request->filled('semester_no')) {
            $program = Program::find($request->program_id);
            if ($request->semester_no > $program->total_semesters) {
                $label = $program->termLabel();
                return response()->json([
                    'message' => "{$program->name} has {$program->total_semesters} {$label}s.",
                    'errors'  => ['semester_no' => ["{$label} must be between 1 and {$program->total_semesters}."]],
                ], 422);
            }
        }

        $challan = DB::transaction(function () use ($request, $feeTypes) {
            $challan = $this->challanService->generateForStudent(
                student:    User::findOrFail($request->student_id),
                programId:  $request->program_id ? (int) $request->program_id : null,
                feeTypes:   $feeTypes,
                semesterNo: $request->semester_no ? (int) $request->semester_no : null,
                dueDate:    Carbon::parse($request->due_date),
                title:      $request->title,
                extraItems: $request->input('items', []),
                candidateType: $request->input('candidate_type') ?: 'regular',
                examType:      $request->input('exam_type') ?: 'regular',
            );

            AuditLog::record('challan.generated', $challan, [
                'challan_no' => $challan->challan_no,
                'scope'      => 'custom',
                'fee_types'  => $feeTypes,
            ]);

            return $challan;
        });

        return response()->json([
            'message' => 'Challan generated successfully.',
            'challan' => $challan->load('items', 'program', 'student'),
        ], 201);
    }

    // ── Cancel a challan ──────────────────────────────────────────
    // POST /api/challans/{challan}/cancel
    public function cancel(Challan $challan)
    {
        if ($challan->status === 'paid') {
            return response()->json(['message' => 'Cannot cancel a paid challan.'], 422);
        }

        $challan->update(['status' => 'cancelled']);

        AuditLog::record('challan.cancelled', $challan, [
            'challan_no' => $challan->challan_no,
        ]);

        return response()->json(['message' => 'Challan cancelled.', 'challan' => $challan->fresh()]);
    }

    // ── Admin: mark challan as paid manually ──────────────────────
    // POST /api/challans/{challan}/mark-paid
    public function markPaid(Request $request, Challan $challan)
    {
        if ($challan->status === 'paid') {
            return response()->json(['message' => 'Challan is already paid.'], 422);
        }

        if ($challan->status === 'cancelled') {
            return response()->json(['message' => 'Cannot mark a cancelled challan as paid.'], 422);
        }

        if ((float) $challan->total_amount <= 0) {
            return response()->json(['message' => 'This challan has no amount to pay. Add a fee line first.'], 422);
        }

        $request->validate([
            'payment_method'    => 'required|in:cash,bank_transfer,online',
            'payment_reference' => 'nullable|string|max:255',
            'bank_name'         => 'nullable|string|max:255',
            'slip'              => 'nullable|file|mimes:jpg,jpeg,png,pdf|max:2048',
            'paid_at'           => 'required|date',
            'notes'             => 'nullable|string|max:1000',
        ]);

        DB::beginTransaction();
        try {

            $slipPath = null;
            if ($request->hasFile('slip')) {
                $slipPath = $request->file('slip')->store(
                "colleges/{$challan->college_id}/slips/{$challan->id}",
                'private'
                );
            }

            Payment::create([
                'challan_id'        => $challan->id,
                'college_id'        => $challan->college_id,
                'student_id'        => $challan->student_id,
                'amount_paid'       => $challan->total_amount,
                'payment_method'    => $request->payment_method,
                'payment_reference' => $request->payment_reference,
                'bank_name'         => $request->bank_name,
                'slip_path'         => $slipPath,
                'paid_at'           => $request->paid_at,
                'notes'             => $request->notes,
                'recorded_by'       => $request->user()->id,
                'slip_verified'     => true,
                'slip_verified_by'  => $request->user()->id,
                'slip_verified_at'  => now(),
                'slip_status'       => $slipPath ? 'approved' : null,   // a slip the admin attached is approved
            ]);

            $challan->update(['status' => 'paid']);

            AuditLog::record('challan.marked_paid', $challan, [
                'challan_no'     => $challan->challan_no,
                'amount'         => $challan->total_amount,
                'payment_method' => $request->payment_method,
            ]);

            DB::commit();
        } catch (\Throwable $e) {
            DB::rollBack();
            throw $e;
        }

        return response()->json([
            'message' => 'Payment recorded and challan marked as paid.',
            'challan' => $challan->fresh()->load('payments'),
        ]);
    }

    // ── Student: upload payment slip ──────────────────────────────
    // POST /api/challans/{challan}/upload-slip
    public function uploadSlip(Request $request, Challan $challan)
    {
        // Only the challan's student can upload
        if ((int) $challan->student_id !== (int) $request->user()->id) {
            return response()->json(['message' => 'Unauthorized.'], 403);
        }

        if ($challan->status !== 'unpaid' && $challan->status !== 'overdue') {
            return response()->json([
                'message' => 'Slip can only be uploaded for unpaid or overdue challans.',
            ], 422);
        }

        if ((float) $challan->total_amount <= 0) {
            return response()->json(['message' => 'This challan has no amount to pay.'], 422);
        }

        // One slip under review at a time. A rejected slip can be replaced by a new one.
        if ($challan->payments()->where('slip_status', 'pending')->exists()) {
            return response()->json([
                'message' => 'Your slip for this challan is already awaiting verification.',
            ], 422);
        }

        $request->validate([
            'slip'              => 'required|file|mimes:jpg,jpeg,png,pdf|max:2048',
            'payment_method'    => 'nullable|in:cash,bank_transfer,online',
            'payment_reference' => 'nullable|string|max:255',
            'bank_name'         => 'nullable|string|max:255',
            'paid_at'           => 'required|date|before_or_equal:today',
        ]);

        $college = app('current_college');
        $file    = $request->file('slip');
        $path    = $file->store(
            "colleges/{$college->id}/slips/{$challan->id}",
            'private'
        );

        // Create an unverified payment record
        $payment = Payment::create([
            'challan_id'        => $challan->id,
            'college_id'        => $challan->college_id,
            'student_id'        => $request->user()->id,
            'amount_paid'       => $challan->total_amount,
            'payment_method'    => $request->input('payment_method') ?: 'bank_transfer',
            'payment_reference' => $request->payment_reference,
            'bank_name'         => $request->bank_name,
            'paid_at'           => $request->paid_at,
            'slip_path'         => $path,
            'slip_verified'     => false,
            'slip_status'       => 'pending',
        ]);

        AuditLog::record('payment.slip_uploaded', $payment, ['challan_no' => $challan->challan_no]);

        return response()->json([
            'message' => 'Payment slip uploaded. Awaiting admin verification.',
            'payment' => $payment,
        ], 201);
    }

    // ── Admin: verify uploaded payment slip ───────────────────────
    // POST /api/payments/{payment}/verify-slip
    public function verifySlip(Request $request, Payment $payment)
    {
        if ($payment->slip_verified || ($payment->slip_status && $payment->slip_status !== 'pending')) {
            return response()->json(['message' => 'This slip has already been reviewed.'], 422);
        }

        if (empty($payment->slip_path)) {
            return response()->json(['message' => 'No slip uploaded for this payment.'], 422);
        }

        $request->validate([
            'approved' => 'required|boolean',
            'remarks'  => 'nullable|string|max:500',   // reason shown to the student when rejected
            'notes'    => 'nullable|string|max:500',
        ]);

        $approved = $request->boolean('approved');
        $challan  = $payment->challan;

        if ($approved && in_array($challan->status, ['paid', 'cancelled'], true)) {
            return response()->json(['message' => "This challan is already {$challan->status}."], 422);
        }

        DB::beginTransaction();
        try {
            $payment->update([
                'slip_verified'     => true,
                'slip_verified_by'  => $request->user()->id,
                'slip_verified_at'  => now(),
                'slip_status'       => $approved ? 'approved' : 'rejected',
                'slip_remarks'      => $request->input('remarks'),
                'notes'             => $request->input('notes', $payment->notes),
            ]);

            if ($approved) {
                $challan->update(['status' => 'paid']);
            }

            AuditLog::record('payment.slip_verified', $payment, [
                'approved'   => $approved,
                'challan_no' => $challan->challan_no,
                'remarks'    => $request->input('remarks'),
            ]);

            DB::commit();
        } catch (\Throwable $e) {
            DB::rollBack();
            throw $e;
        }

        return response()->json([
            'message' => $approved ? 'Slip approved. Challan marked as paid.' : 'Slip rejected. The student can upload a new one.',
            'payment' => $payment->fresh(),
        ]);
    }

    // ── Download slip ─────────────────────────────────────────────
    // GET /api/payments/{payment}/slip
    // Admins see any slip in their college; a student only their own.
    public function downloadSlip(Request $request, Payment $payment)
    {
        if ($request->user()->isStudent() && (int) $payment->student_id !== (int) $request->user()->id) {
            return response()->json(['message' => 'Slip not found.'], 404);
        }
        if (empty($payment->slip_path) || !Storage::disk('private')->exists($payment->slip_path)) {
            return response()->json(['message' => 'Slip not found.'], 404);
        }

        return Storage::disk('private')->download($payment->slip_path);
    }

        // ── Generate PDF challan ──────────────────────────────────────
    // GET /api/challans/{challan}/pdf
    public function pdf(Request $request, Challan $challan)
    {
        // A student may only download their own challan.
        if ($request->user()->isStudent() && (int) $challan->student_id !== (int) $request->user()->id) {
            return response()->json(['message' => 'Not found.'], 404);
        }

        $challan->load(['items', 'student', 'application.program', 'program', 'college']);

        // Verification QR, drawn on every copy. SVG, not PNG: the PNG writer needs the
        // imagick extension, which neither XAMPP nor the server has (it failed silently).
        $verifyText = ($challan->college->name ?? '')
            . ' | Challan: ' . $challan->challan_no
            . ' | Amount: Rs. ' . number_format($challan->total_amount, 2)
            . ' | Due: ' . $challan->due_date?->format('d-m-Y');
        try {
            $qrSvg = (string) \SimpleSoftwareIO\QrCode\Facades\QrCode::format('svg')
                ->size(200)->margin(0)->errorCorrection('M')->generate($verifyText);
            $qrData = 'data:image/svg+xml;base64,' . base64_encode($qrSvg);
        } catch (\Throwable $e) {
            report($e);
            $qrData = null; // QR is optional; never let it break the PDF
        }

        // Resolve the college logo to a base64 data URI if one is set on the public disk.
        $logoData = null;
        $logoSetting = \App\Models\Setting::where('college_id', $challan->college_id)
            ->where('key', 'logo')->value('value');
        if ($logoSetting) {
            // The URL may sit under a sub-folder on the server (e.g. /cms/uos/storage/media/logo.png),
            // so keep only what comes after the last "/storage/" to get the path on the public disk.
            $urlPath = parse_url($logoSetting, PHP_URL_PATH) ?: $logoSetting;
            $pos     = strrpos($urlPath, '/storage/');
            $path    = ltrim($pos === false ? $urlPath : substr($urlPath, $pos + strlen('/storage/')), '/');
            if ($path !== '' && \Illuminate\Support\Facades\Storage::disk('public')->exists($path)) {
                $bytes = \Illuminate\Support\Facades\Storage::disk('public')->get($path);
                $mime  = class_exists(\finfo::class)
                    ? ((new \finfo(FILEINFO_MIME_TYPE))->buffer($bytes) ?: 'image/png')
                    : (str_ends_with(strtolower($path), '.png') ? 'image/png' : 'image/jpeg');
                $logoData = 'data:' . $mime . ';base64,' . base64_encode($bytes);
            }
        }

        $pdf = Pdf::loadView('challans.pdf', [
            'challan'  => $challan,
            'college'  => $challan->college,
            'student'  => $challan->student,
            'program'  => $challan->program ?? $challan->application?->program,   // either may be null
            'qrData'   => $qrData,
            'logoData' => $logoData,
        ])->setPaper('a4', 'landscape');

        return $pdf->download("challan-{$challan->challan_no}.pdf");
    }

    // GET /api/my-challans/{challan} — student views their OWN challan only.
    public function myShow(Request $request, Challan $challan)
    {
        // BelongsToTenant already scoped $challan to the college. Now enforce ownership.
        if ($challan->student_id !== $request->user()->id) {
            return response()->json(['message' => 'Not found.'], 404);
        }

        // Same as the admin view: refresh the late fee line first, then send the lines.
        $this->challanService->applyLateFee($challan);

        $challan->load(['items', 'application.program', 'program', 'payments']);

        return response()->json(array_merge($challan->toArray(), [
            'installment_set' => $challan->installmentSet(),   // same student's parts only
        ]));
    }

    // Swap a line with its neighbour. Lines are renumbered 1..n first so equal
    // sort_order values never block a move. The late fee line stays last (999).
    private function moveItem(Challan $challan, ChallanItem $item, string $dir): void
    {
        if ($item->type === 'late_fee') {
            return;
        }

        DB::transaction(function () use ($challan, $item, $dir) {
            $lines = $challan->items()->where('type', '!=', 'late_fee')->orderBy('sort_order')->orderBy('id')->get()->values();
            $i = $lines->search(fn ($l) => $l->id === $item->id);
            $j = $dir === 'up' ? $i - 1 : $i + 1;
            if ($i === false || $j < 0 || $j >= $lines->count()) {
                return;   // already first/last
            }

            $ordered = $lines->all();
            [$ordered[$i], $ordered[$j]] = [$ordered[$j], $ordered[$i]];
            foreach ($ordered as $n => $line) {
                if ($line->sort_order !== $n + 1) {
                    $line->update(['sort_order' => $n + 1]);
                }
            }
        });

        $item->refresh();
    }

    // ── College admin: add a line-item to a challan ───────────────
    // POST /api/challans/{challan}/items
    public function addItem(Request $request, Challan $challan)
    {
        if (!in_array($challan->status, ['unpaid', 'overdue'])) {
            return response()->json([
                'message' => 'Items can only be changed on an unpaid or overdue challan.',
            ], 422);
        }

        $validated = $request->validate([
            'label'  => 'required|string|max:255',
            'amount' => 'required|numeric',              // negative allowed (discount)
            'type'   => 'required|in:fee,discount,late_fee,conditional',
        ]);

        // Place new line at the end.
        $nextOrder = (int) $challan->items()->max('sort_order') + 1;

        $item = $challan->items()->create([
            'label'      => $validated['label'],
            'amount'     => $validated['amount'],
            'type'       => $validated['type'],
            'sort_order' => $nextOrder,
        ]);

        $challan->recomputeTotal();

        AuditLog::record('challan.item_added', $challan, [
            'challan_no' => $challan->challan_no,
            'label'      => $item->label,
            'amount'     => $item->amount,
            'type'       => $item->type,
        ]);

        return response()->json([
            'message' => 'Line-item added.',
            'challan' => $challan->fresh('items'),
        ], 201);
    }

    // ── College admin: edit a line-item ───────────────────────────
    // PUT /api/challans/{challan}/items/{item}
    public function updateItem(Request $request, Challan $challan, ChallanItem $item)
    {
        // Ensure the item belongs to this challan (defence in depth).
        if ((int) $item->challan_id !== (int) $challan->id) {
            return response()->json(['message' => 'Item does not belong to this challan.'], 404);
        }

        if (!in_array($challan->status, ['unpaid', 'overdue'])) {
            return response()->json([
                'message' => 'Items can only be changed on an unpaid or overdue challan.',
            ], 422);
        }

        $validated = $request->validate([
            'label'  => 'sometimes|required|string|max:255',
            'amount' => 'sometimes|required|numeric',
            'type'   => 'sometimes|in:fee,discount,late_fee,conditional',
            'move'   => 'sometimes|in:up,down',   // reorder: swap with the line above/below
        ]);

        // The late fee line is recalculated from the college's policy whenever the challan
        // is viewed, so a manual label/amount edit would be silently overwritten.
        if ($item->type === 'late_fee' && array_intersect_key($validated, array_flip(['label', 'amount', 'type']))) {
            return response()->json([
                'message' => 'The late fee is calculated automatically and cannot be edited.',
            ], 422);
        }

        if (isset($validated['move'])) {
            $this->moveItem($challan, $item, $validated['move']);
            unset($validated['move']);
        }

        if ($validated) {
            $old = $item->only(['label', 'amount', 'type']);
            $oldTotal = $challan->total_amount;

            DB::transaction(function () use ($challan, $item, $validated, $old, $oldTotal) {
                $item->update($validated);
                $challan->recomputeTotal();

                AuditLog::record('challan.item_updated', $challan, [
                    'challan_no'   => $challan->challan_no,
                    'item_id'      => $item->id,
                    'label'        => $item->label,
                    'amount'       => $item->amount,
                    'type'         => $item->type,
                    'total_amount' => $challan->total_amount,
                ], array_merge($old, ['total_amount' => $oldTotal]));
            });
        }

        return response()->json([
            'message' => 'Line-item updated.',
            'challan' => $challan->fresh('items'),
        ]);
    }

    // ── College admin: remove a line-item ─────────────────────────
    // DELETE /api/challans/{challan}/items/{item}
    public function deleteItem(Challan $challan, ChallanItem $item)
    {
        if ((int) $item->challan_id !== (int) $challan->id) {
            return response()->json(['message' => 'Item does not belong to this challan.'], 404);
        }

        if (!in_array($challan->status, ['unpaid', 'overdue'])) {
            return response()->json([
                'message' => 'Items can only be changed on an unpaid or overdue challan.',
            ], 422);
        }

        $snapshot = ['label' => $item->label, 'amount' => $item->amount, 'type' => $item->type];
        $item->delete();
        $challan->recomputeTotal();

        AuditLog::record('challan.item_removed', $challan, array_merge(
            ['challan_no' => $challan->challan_no],
            $snapshot
        ));

        return response()->json([
            'message' => 'Line-item removed.',
            'challan' => $challan->fresh('items'),
        ]);
    }

}