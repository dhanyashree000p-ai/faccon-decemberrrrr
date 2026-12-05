const state = {
  clerk: null,
  me: null,
  boot: null,
  view: 'overview',
  authMode: 'login',
  otpPending: false,
  resetStage: 'request',
  flash: null,
  selectedFacultyId: '',
  selectedDate: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
  slots: [],
  selectedSlot: null,
  facultyTab: 'active',
  searchQuery: '',
  deptFilter: '',
  sse: null
};

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function setFlash(type, msg) {
  state.flash = msg ? { type, msg } : null;
  render();
}

async function api(url, opts = {}) {
  const token = state.clerk?.session ? await state.clerk.session.getToken() : '';
  const headers = { ...(opts.headers || {}) };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (opts.body && !(opts.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(url, {
    ...opts,
    headers,
    body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body
  });
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function loadClerkScript(pk) {
  return new Promise((resolve, reject) => {
    if (window.Clerk) return resolve();
    const match = pk.match(/^pk_(?:test|live)_([A-Za-z0-9+/=]+)/);
    let domain = '';
    if (match) {
      try { domain = atob(match[1]).replace(/\$$/, ''); } catch {}
    }
    const src = domain
      ? `https://${domain}/npm/@clerk/clerk-js@5/dist/clerk.browser.js`
      : 'https://cdn.jsdelivr.net/npm/@clerk/clerk-js@5/dist/clerk.browser.js';
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.crossOrigin = 'anonymous';
    s.setAttribute('data-clerk-publishable-key', pk);
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('Failed to load Clerk authentication SDK'));
    document.head.appendChild(s);
  });
}

async function init() {
  try {
    const cfg = await fetch('/api/auth/config').then(r => r.json());
    if (!cfg.enabled || !cfg.publishable_key) {
      document.getElementById('app').innerHTML = `
        <div class="lg"><div class="card">
          <div class="logo" style="color:var(--nv);margin-bottom:8px;">FAC-CON</div>
          <div class="al er">Clerk keys are not configured yet. Add <code>CLERK_PUBLISHABLE_KEY</code> and <code>CLERK_SECRET_KEY</code> in your Render Environment Variables.</div>
        </div></div>`;
      return;
    }
    await loadClerkScript(cfg.publishable_key);
    state.clerk = window.Clerk;
    await state.clerk.load();

    if (window.location.pathname === '/sso-callback') {
      await state.clerk.handleRedirectCallback();
      window.history.replaceState({}, '', '/');
    }

    await syncSession();
  } catch (err) {
    document.getElementById('app').innerHTML = `
      <div class="lg"><div class="card">
        <div class="logo" style="color:var(--nv);margin-bottom:8px;">FAC-CON</div>
        <div class="al er">${esc(err.message)}</div>
      </div></div>`;
  }
}

async function syncSession() {
  if (!state.clerk?.user) {
    state.me = null;
    state.boot = null;
    if (state.sse) { state.sse.close(); state.sse = null; }
    render();
    return;
  }
  try {
    state.me = await api('/api/auth/me');
    if (state.me.role === 'admin' || (!state.me.needs_profile && state.me.status === 'active')) {
      await refreshBootstrap();
      connectSSE();
    }
  } catch (err) {
    state.me = null;
    setFlash('er', err.message);
  }
  render();
}

async function refreshBootstrap() {
  state.boot = await api('/api/bootstrap');
  if (!state.selectedFacultyId && state.boot.faculty?.length) {
    state.selectedFacultyId = state.boot.faculty[0].faculty_id;
  }
}

function connectSSE() {
  if (state.sse) return;
  state.sse = new EventSource('/api/events');
  state.sse.onmessage = async (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'mutation' && state.me) {
        await refreshBootstrap();
        render();
      }
    } catch {}
  };
}

// Auth Actions
async function handleSignIn(e) {
  e.preventDefault();
  setFlash(null, null);
  const identifier = document.getElementById('login-email').value.trim();
  const password = document.getElementById('login-password').value;
  try {
    const res = await state.clerk.client.signIn.create({ identifier, password });
    if (res.status === 'complete') {
      await state.clerk.setActive({ session: res.createdSessionId });
      await syncSession();
    } else {
      setFlash('wn', 'Additional verification required. Please check your email or use Google Sign-In.');
    }
  } catch (err) {
    setFlash('er', err.errors?.[0]?.longMessage || err.message);
  }
}

async function handleGoogleOAuth() {
  setFlash(null, null);
  try {
    await state.clerk.client.signIn.authenticateWithRedirect({
      strategy: 'oauth_google',
      redirectUrl: `${window.location.origin}/sso-callback`,
      redirectUrlComplete: `${window.location.origin}/`
    });
  } catch (err) {
    setFlash('er', err.errors?.[0]?.longMessage || err.message);
  }
}

async function handleSignUp(e, role) {
  e.preventDefault();
  setFlash(null, null);
  const emailAddress = document.getElementById(role === 'student' ? 'reg-student-email' : 'reg-faculty-email').value.trim();
  const password = document.getElementById(role === 'student' ? 'reg-student-password' : 'reg-faculty-password').value;
  const fullName = document.getElementById(role === 'student' ? 'reg-student-name' : 'reg-faculty-name').value.trim();
  const parts = fullName.split(/\s+/);
  const firstName = parts[0] || '';
  const lastName = parts.slice(1).join(' ') || '';

  const draft = role === 'student'
    ? {
        role: 'student',
        full_name: fullName,
        usn: document.getElementById('reg-student-usn').value.trim(),
        department_id: document.getElementById('reg-student-dept').value,
        semester: document.getElementById('reg-student-sem').value,
        section: document.getElementById('reg-student-sec').value
      }
    : {
        role: 'faculty',
        full_name: fullName,
        department_id: document.getElementById('reg-faculty-dept').value,
        designation: document.getElementById('reg-faculty-designation').value.trim(),
        cabin_location: document.getElementById('reg-faculty-cabin').value.trim()
      };
  sessionStorage.setItem('faccon_pending_profile', JSON.stringify(draft));

  try {
    const res = await state.clerk.client.signUp.create({ emailAddress, password, firstName, lastName });
    if (res.status === 'complete') {
      await state.clerk.setActive({ session: res.createdSessionId });
      await api('/api/auth/profile', { method: 'POST', body: draft });
      sessionStorage.removeItem('faccon_pending_profile');
      await syncSession();
    } else {
      await state.clerk.client.signUp.prepareEmailAddressVerification({ strategy: 'email_code' });
      state.otpPending = true;
      setFlash('ok', 'Verification code sent to your email. Enter the 6-digit OTP below.');
    }
  } catch (err) {
    setFlash('er', err.errors?.[0]?.longMessage || err.message);
  }
}

async function handleVerifySignUpOtp(e) {
  e.preventDefault();
  const code = document.getElementById('signup-otp-code').value.trim();
  try {
    const res = await state.clerk.client.signUp.attemptEmailAddressVerification({ code });
    if (res.status === 'complete') {
      await state.clerk.setActive({ session: res.createdSessionId });
      const raw = sessionStorage.getItem('faccon_pending_profile');
      if (raw) {
        await api('/api/auth/profile', { method: 'POST', body: JSON.parse(raw) });
        sessionStorage.removeItem('faccon_pending_profile');
      }
      state.otpPending = false;
      await syncSession();
    }
  } catch (err) {
    setFlash('er', err.errors?.[0]?.longMessage || err.message);
  }
}

async function handleCompleteOAuthProfile(e, role) {
  e.preventDefault();
  setFlash(null, null);
  try {
    const body = role === 'student'
      ? {
          role: 'student',
          full_name: document.getElementById('oauth-name').value.trim(),
          usn: document.getElementById('oauth-usn').value.trim(),
          department_id: document.getElementById('oauth-dept').value,
          semester: document.getElementById('oauth-sem').value,
          section: document.getElementById('oauth-sec').value
        }
      : {
          role: 'faculty',
          full_name: document.getElementById('oauth-name').value.trim(),
          department_id: document.getElementById('oauth-dept').value,
          designation: document.getElementById('oauth-designation').value.trim(),
          cabin_location: document.getElementById('oauth-cabin').value.trim()
        };
    await api('/api/auth/profile', { method: 'POST', body });
    await syncSession();
  } catch (err) {
    setFlash('er', err.message);
  }
}

async function handleSendResetOtp(e) {
  e.preventDefault();
  const identifier = document.getElementById('reset-email').value.trim();
  try {
    await state.clerk.client.signIn.create({ strategy: 'reset_password_email_code', identifier });
    state.resetStage = 'verify';
    setFlash('ok', 'Password reset OTP sent to your email.');
  } catch (err) {
    setFlash('er', err.errors?.[0]?.longMessage || err.message);
  }
}

async function handleCompleteReset(e) {
  e.preventDefault();
  const code = document.getElementById('reset-otp').value.trim();
  const password = document.getElementById('reset-new-password').value;
  try {
    const res = await state.clerk.client.signIn.attemptFirstFactor({ strategy: 'reset_password_email_code', code, password });
    if (res.status === 'complete') {
      await state.clerk.setActive({ session: res.createdSessionId });
      state.resetStage = 'request';
      state.authMode = 'login';
      await syncSession();
    }
  } catch (err) {
    setFlash('er', err.errors?.[0]?.longMessage || err.message);
  }
}

async function handleSignOut() {
  if (state.clerk) await state.clerk.signOut();
  state.me = null;
  state.boot = null;
  state.view = 'overview';
  render();
}

// Rendering helpers
function renderHeader() {
  const u = state.me;
  return `
    <div class="top">
      <div class="logo">FAC-CON <span style="font-weight:400;font-size:13px;color:#c4cde2;">| Faculty Consultation Portal</span></div>
      <div class="top-meta">
        ${u ? `<span>${esc(u.email)} (${esc(u.role.toUpperCase())} &middot; ${esc(u.uid)})</span>
        <button class="b2" style="color:#fff;border-color:#5a6a8f;" onclick="handleSignOut()" data-testid="auth-signout-button">Sign Out</button>` : ''}
      </div>
    </div>`;
}

function renderAuth() {
  const flashHtml = state.flash ? `<div class="al ${esc(state.flash.type)}">${esc(state.flash.msg)}</div>` : '';
  const depts = `
    <option value="DEPT001">Computer Science and Engineering</option>
    <option value="DEPT002">Artificial Intelligence and Machine Learning</option>
    <option value="DEPT003">Information Science and Engineering</option>
    <option value="DEPT004">Electronics and Communication Engineering</option>
    <option value="DEPT005">Mechanical Engineering</option>
    <option value="DEPT006">Civil Engineering</option>`;

  if (state.otpPending) {
    return `${renderHeader()}<div class="lg"><div class="card">
      <h1>Verify College Email</h1>
      <p class="mu">Enter the 6-digit verification code sent to your email address.</p>
      ${flashHtml}
      <form onsubmit="handleVerifySignUpOtp(event)">
        <label>Verification OTP</label>
        <input id="signup-otp-code" required placeholder="123456" />
        <div style="margin-top:14px;display:flex;gap:8px;">
          <button class="b1" type="submit">Verify & Complete Registration</button>
          <button class="b2" type="button" onclick="state.otpPending=false;render()">Back</button>
        </div>
      </form>
    </div></div>`;
  }

  if (state.authMode === 'register_student') {
    return `${renderHeader()}<div class="lg"><div class="card">
      <h1>Student Account Registration</h1>
      <p class="mu">Create your institutional student profile to book faculty consultations.</p>
      ${flashHtml}
      <form onsubmit="handleSignUp(event, 'student')">
        <label>Full Name</label>
        <input id="reg-student-name" data-testid="student-reg-name-input" required placeholder="e.g. Dhanyashree P" />
        <label>University Serial Number (USN)</label>
        <input id="reg-student-usn" data-testid="student-reg-usn-input" required placeholder="e.g. 1VA25CI035" />
        <label>Email Address</label>
        <input id="reg-student-email" data-testid="student-reg-email-input" type="email" required placeholder="student@saividya.ac.in" />
        <label>Department</label>
        <select id="reg-student-dept" data-testid="student-reg-dept-select">${depts}</select>
        <div class="grid-2">
          <div><label>Semester (1-8)</label><select id="reg-student-sem" data-testid="student-reg-sem-select">${[1,2,3,4,5,6,7,8].map(n=>`<option value="${n}">Semester ${n}</option>`).join('')}</select></div>
          <div><label>Section</label><select id="reg-student-sec" data-testid="student-reg-sec-select"><option value="A">Section A</option><option value="B">Section B</option><option value="C">Section C</option></select></div>
        </div>
        <label>Set Password</label>
        <input id="reg-student-password" data-testid="student-reg-password-input" type="password" required minlength="8" />
        <div style="margin-top:16px;display:flex;gap:8px;align-items:center;">
          <button class="b1" type="submit" data-testid="student-reg-submit-button">Create Student Account</button>
          <button class="b2" type="button" onclick="state.authMode='login';setFlash(null,null)">Back to Sign In</button>
        </div>
      </form>
    </div></div>`;
  }

  if (state.authMode === 'register_faculty') {
    return `${renderHeader()}<div class="lg"><div class="card">
      <h1>Faculty Account Application</h1>
      <div class="al" data-testid="faculty-approval-pending-note">Requires Administrator approval prior to portal access.</div>
      ${flashHtml}
      <form onsubmit="handleSignUp(event, 'faculty')">
        <label>Faculty Full Name with Title</label>
        <input id="reg-faculty-name" data-testid="faculty-reg-name-input" required placeholder="e.g. Dr. Kavitha Rao" />
        <label>Institutional Email</label>
        <input id="reg-faculty-email" data-testid="faculty-reg-email-input" type="email" required placeholder="faculty@saividya.ac.in" />
        <label>Department</label>
        <select id="reg-faculty-dept" data-testid="faculty-reg-dept-select">${depts}</select>
        <label>Designation</label>
        <input id="reg-faculty-designation" data-testid="faculty-reg-designation-input" required placeholder="Assistant Professor" />
        <label>Cabin Location</label>
        <input id="reg-faculty-cabin" data-testid="faculty-reg-cabin-input" required placeholder="C Block, Ground Floor, Room 208" />
        <label>Password</label>
        <input id="reg-faculty-password" data-testid="faculty-reg-password-input" type="password" required minlength="8" />
        <div style="margin-top:16px;display:flex;gap:8px;align-items:center;">
          <button class="b1" type="submit" data-testid="faculty-reg-submit-button">Submit Faculty Registration</button>
          <button class="b2" type="button" onclick="state.authMode='login';setFlash(null,null)">Back to Sign In</button>
        </div>
      </form>
    </div></div>`;
  }

  if (state.authMode === 'forgot') {
    return `${renderHeader()}<div class="lg"><div class="card">
      <h1>Password Reset & OTP Verification</h1>
      ${flashHtml}
      ${state.resetStage === 'request' ? `
        <form onsubmit="handleSendResetOtp(event)">
          <label>Registered Email</label>
          <input id="reset-email" data-testid="auth-reset-email-input" type="email" required />
          <div style="margin-top:14px;display:flex;gap:8px;">
            <button class="b1" type="submit" data-testid="auth-reset-send-otp-button">Send OTP Verification Code</button>
            <button class="b2" type="button" onclick="state.authMode='login';setFlash(null,null)">Cancel</button>
          </div>
        </form>` : `
        <form onsubmit="handleCompleteReset(event)">
          <label>6-Digit Email OTP</label>
          <input id="reset-otp" data-testid="auth-reset-otp-input" required />
          <label>New Password</label>
          <input id="reset-new-password" data-testid="auth-reset-new-password-input" type="password" required minlength="8" />
          <div style="margin-top:14px;display:flex;gap:8px;">
            <button class="b1" type="submit" data-testid="auth-reset-submit-button">Update Password</button>
            <button class="b2" type="button" onclick="state.resetStage='request';render()">Resend</button>
          </div>
        </form>`}
    </div></div>`;
  }

  return `${renderHeader()}<div class="lg"><div class="card">
    <h1 style="font-size:26px;">Institutional Sign In</h1>
    <p class="mu">FAC-CON &mdash; Faculty Appointment & Consultation Management System</p>
    ${flashHtml}
    <form onsubmit="handleSignIn(event)">
      <label>Institutional Email ID</label>
      <input id="login-email" data-testid="auth-login-email-input" type="email" required placeholder="name@saividya.ac.in" />
      <label>Password</label>
      <input id="login-password" data-testid="auth-login-password-input" type="password" required />
      <div style="margin-top:14px;display:flex;flex-direction:column;gap:8px;">
        <button class="b1" type="submit" data-testid="auth-login-submit-button">Sign In</button>
        <button class="b2" type="button" onclick="handleGoogleOAuth()" data-testid="auth-google-oauth-button">Sign in with Institutional Google</button>
      </div>
    </form>
    <div style="margin-top:16px;padding-top:12px;border-top:1px solid var(--bd);display:flex;flex-direction:column;gap:6px;">
      <button class="link-btn" style="text-align:left;" onclick="state.authMode='register_student';setFlash(null,null)" data-testid="auth-nav-register-student-link">New Student? Register</button>
      <button class="link-btn" style="text-align:left;" onclick="state.authMode='register_faculty';setFlash(null,null)" data-testid="auth-nav-register-faculty-link">New Faculty? Apply for Account</button>
      <button class="link-btn" style="text-align:left;" onclick="state.authMode='forgot';state.resetStage='request';setFlash(null,null)" data-testid="auth-nav-forgot-password-link">Forgot Password?</button>
    </div>
  </div></div>`;
}

function renderOnboardingOrPending() {
  const u = state.me;
  const flashHtml = state.flash ? `<div class="al ${esc(state.flash.type)}">${esc(state.flash.msg)}</div>` : '';
  if (u.status === 'pending_approval') {
    return `${renderHeader()}<div class="lg"><div class="card">
      <h1>Faculty Application Pending</h1>
      <div class="bd wn" data-testid="faculty-approval-status-badge" style="margin:8px 0;">Pending approval</div>
      <p>Your faculty registration for <strong>${esc(u.email)}</strong> has been received and is awaiting verification by an Institutional Administrator.</p>
      <button class="b2" onclick="syncSession()">Refresh Status</button>
    </div></div>`;
  }
  if (u.status === 'rejected') {
    return `${renderHeader()}<div class="lg"><div class="card">
      <h1>Application Not Approved</h1>
      <div class="al er">Your faculty registration request was declined by the administrator. Please contact Academic Affairs.</div>
    </div></div>`;
  }

  // Complete profile after Google OAuth
  const roleChoice = state.oauthRole || 'student';
  const depts = `
    <option value="DEPT001">Computer Science and Engineering</option>
    <option value="DEPT002">Artificial Intelligence and Machine Learning</option>
    <option value="DEPT003">Information Science and Engineering</option>
    <option value="DEPT004">Electronics and Communication Engineering</option>
    <option value="DEPT005">Mechanical Engineering</option>
    <option value="DEPT006">Civil Engineering</option>`;

  return `${renderHeader()}<div class="lg"><div class="card">
    <h1>Complete Your FAC-CON Profile</h1>
    <p class="mu">Signed in as <strong>${esc(u.email)}</strong>. Select your institutional role to continue.</p>
    ${flashHtml}
    <div style="display:flex;gap:8px;margin:12px 0;">
      <button type="button" class="${roleChoice==='student'?'b1':'b2'}" onclick="state.oauthRole='student';render()">I am a Student</button>
      <button type="button" class="${roleChoice==='faculty'?'b1':'b2'}" onclick="state.oauthRole='faculty';render()">I am Faculty</button>
    </div>
    <form onsubmit="handleCompleteOAuthProfile(event, '${roleChoice}')">
      <label>Full Name</label>
      <input id="oauth-name" required value="${esc(state.clerk?.user?.fullName || '')}" />
      <label>Department</label>
      <select id="oauth-dept">${depts}</select>
      ${roleChoice === 'student' ? `
        <label>USN</label>
        <input id="oauth-usn" required placeholder="1VA25CI035" />
        <div class="grid-2">
          <div><label>Semester</label><select id="oauth-sem">${[1,2,3,4,5,6,7,8].map(n=>`<option value="${n}">Semester ${n}</option>`).join('')}</select></div>
          <div><label>Section</label><select id="oauth-sec"><option value="A">A</option><option value="B">B</option><option value="C">C</option></select></div>
        </div>
      ` : `
        <label>Designation</label>
        <input id="oauth-designation" required placeholder="Assistant Professor" />
        <label>Cabin Location</label>
        <input id="oauth-cabin" required placeholder="C Block, Room 208" />
      `}
      <div style="margin-top:14px;">
        <button class="b1" type="submit">Save & Enter Portal</button>
      </div>
    </form>
  </div></div>`;
}

// Portal Actions
async function loadSlots() {
  if (!state.selectedFacultyId || !state.selectedDate) return;
  try {
    state.slots = await api(`/api/slots?faculty_id=${encodeURIComponent(state.selectedFacultyId)}&date=${encodeURIComponent(state.selectedDate)}&student_id=${encodeURIComponent(state.me.uid)}`);
    state.selectedSlot = null;
    render();
  } catch (err) {
    setFlash('er', err.message);
  }
}

async function submitBooking(e) {
  e.preventDefault();
  if (!state.selectedSlot) return setFlash('er', 'Please choose an open time slot.');
  try {
    await api('/api/appointments/book', {
      method: 'POST',
      body: {
        faculty_id: state.selectedFacultyId,
        reason_id: document.getElementById('book-reason').value,
        appointment_date: state.selectedDate,
        start_time: state.selectedSlot.s,
        end_time: state.selectedSlot.e,
        student_message: document.getElementById('book-msg').value
      }
    });
    state.selectedSlot = null;
    await refreshBootstrap();
    setFlash('ok', 'Appointment confirmed! Check My Appointments for details.');
  } catch (err) {
    setFlash('er', err.message);
  }
}

async function respondInvite(id, action) {
  try {
    const reason = action === 'decline' ? (prompt('Optional reason for declining:') || '') : '';
    await api(`/api/appointments/${id}/${action}`, { method: 'POST', body: { reason } });
    await refreshBootstrap();
    setFlash('ok', action === 'accept' ? 'Meeting invitation accepted.' : 'Meeting invitation declined.');
  } catch (err) {
    setFlash('er', err.message);
  }
}

async function cancelApt(id) {
  const reason = prompt('Reason for cancellation:');
  if (reason === null) return;
  try {
    await api(`/api/appointments/${id}/cancel`, { method: 'POST', body: { reason } });
    await refreshBootstrap();
    setFlash('ok', 'Appointment cancelled.');
  } catch (err) {
    setFlash('er', err.message);
  }
}

async function reportOutcome(id, outcome) {
  try {
    await api(`/api/appointments/${id}/report`, { method: 'POST', body: { outcome } });
    await refreshBootstrap();
    setFlash('ok', 'Meeting outcome recorded.');
  } catch (err) {
    setFlash('er', err.message);
  }
}

async function submitScheduleMeeting(e) {
  e.preventDefault();
  try {
    await api('/api/appointments/schedule-meeting', {
      method: 'POST',
      body: {
        student_id: document.getElementById('inv-student').value,
        reason_id: document.getElementById('inv-reason').value,
        custom_reason: document.getElementById('inv-custom').value,
        appointment_date: document.getElementById('inv-date').value,
        start_time: document.getElementById('inv-start').value,
        end_time: document.getElementById('inv-end').value,
        message: document.getElementById('inv-msg').value
      }
    });
    await refreshBootstrap();
    setFlash('ok', 'Meeting invitation sent to student.');
  } catch (err) {
    setFlash('er', err.message);
  }
}

async function decideFaculty(clerkUserId, decision) {
  if (!confirm(`Are you sure you want to mark this faculty application as '${decision}'?`)) return;
  try {
    await api(`/api/auth/admin/faculty/${encodeURIComponent(clerkUserId)}/decision`, {
      method: 'POST',
      body: { decision }
    });
    await refreshBootstrap();
    setFlash('ok', decision === 'active' ? 'Faculty application approved.' : 'Faculty application rejected.');
  } catch (err) {
    setFlash('er', err.message);
  }
}

async function adminAddDepartment(e) {
  e.preventDefault();
  try {
    await api('/api/departments', { method: 'POST', body: { department_name: document.getElementById('new-dept-name').value } });
    await refreshBootstrap();
    setFlash('ok', 'Department added.');
  } catch (err) { setFlash('er', err.message); }
}

async function adminAddStudent(e) {
  e.preventDefault();
  try {
    await api('/api/students', {
      method: 'POST',
      body: {
        student_name: document.getElementById('adm-stu-name').value,
        usn: document.getElementById('adm-stu-usn').value,
        department_id: document.getElementById('adm-stu-dept').value,
        semester: document.getElementById('adm-stu-sem').value,
        section: document.getElementById('adm-stu-sec').value
      }
    });
    await refreshBootstrap();
    setFlash('ok', 'Student record added.');
  } catch (err) { setFlash('er', err.message); }
}

async function adminAddFaculty(e) {
  e.preventDefault();
  try {
    await api('/api/faculty', {
      method: 'POST',
      body: {
        faculty_name: document.getElementById('adm-fac-name').value,
        email: document.getElementById('adm-fac-email').value,
        department_id: document.getElementById('adm-fac-dept').value,
        designation: document.getElementById('adm-fac-desig').value,
        cabin_location: document.getElementById('adm-fac-cabin').value
      }
    });
    await refreshBootstrap();
    setFlash('ok', 'Faculty record added.');
  } catch (err) { setFlash('er', err.message); }
}

async function adminAddAvailability(e) {
  e.preventDefault();
  try {
    await api('/api/availability', {
      method: 'POST',
      body: {
        faculty_id: document.getElementById('avl-fac').value,
        day_of_week: document.getElementById('avl-day').value,
        start_time: document.getElementById('avl-start').value,
        end_time: document.getElementById('avl-end').value,
        slot_duration_minutes: document.getElementById('avl-dur').value,
        location: document.getElementById('avl-loc').value
      }
    });
    await refreshBootstrap();
    setFlash('ok', 'Consultation availability block added.');
  } catch (err) { setFlash('er', err.message); }
}

async function adminAddTimetable(e) {
  e.preventDefault();
  try {
    await api('/api/timetable', {
      method: 'POST',
      body: {
        faculty_id: document.getElementById('tt-fac').value,
        day_of_week: document.getElementById('tt-day').value,
        start_time: document.getElementById('tt-start').value,
        end_time: document.getElementById('tt-end').value,
        course_name: document.getElementById('tt-course').value,
        classroom: document.getElementById('tt-room').value,
        section: document.getElementById('tt-sec').value
      }
    });
    await refreshBootstrap();
    setFlash('ok', 'Teaching timetable block added.');
  } catch (err) { setFlash('er', err.message); }
}

async function resolveDispute(id, outcome) {
  try {
    await api(`/api/appointments/${id}/resolve`, { method: 'POST', body: { outcome } });
    await refreshBootstrap();
    setFlash('ok', 'Dispute resolved.');
  } catch (err) { setFlash('er', err.message); }
}

async function markAllRead() {
  try {
    await api('/api/notifications/read-all', { method: 'POST' });
    await refreshBootstrap();
  } catch (err) { setFlash('er', err.message); }
}

function renderPortal() {
  const role = state.me.role;
  const b = state.boot;
  const unread = (b.notifications || []).filter(n => !n.read).length;
  const pendingFacCount = (b.pending_faculty || []).length;

  const navItems = role === 'student'
    ? [
        { id: 'overview', label: 'Overview' },
        { id: 'book', label: 'Find faculty & Book' },
        { id: 'invites', label: 'Faculty invitations' },
        { id: 'appointments', label: 'My appointments' },
        { id: 'notifications', label: `Notifications${unread ? ` (${unread})` : ''}` }
      ]
    : role === 'faculty'
    ? [
        { id: 'overview', label: 'Overview' },
        { id: 'appointments', label: 'Appointments' },
        { id: 'schedule', label: 'Schedule Meeting with Student' },
        { id: 'timetable', label: 'My timetable & availability' },
        { id: 'notifications', label: `Notifications${unread ? ` (${unread})` : ''}` }
      ]
    : [
        { id: 'overview', label: 'Overview' },
        { id: 'appointments', label: 'Appointment records' },
        { id: 'students', label: 'Student management' },
        { id: 'facs', label: `Faculty management${pendingFacCount ? ` (${pendingFacCount} pending)` : ''}` },
        { id: 'schedules', label: 'Timetables & Departments' },
        { id: 'audit', label: 'System audit log' }
      ];

  const deptMap = Object.fromEntries((b.departments || []).map(d => [d.department_id, d.department_name]));
  const facMap = Object.fromEntries((b.faculty || []).map(f => [f.faculty_id, f]));
  const stuMap = Object.fromEntries((b.students || []).map(s => [s.student_id, s]));
  const rsnMap = Object.fromEntries((b.reasons || []).map(r => [r.reason_id, r.reason_name]));

  const flashHtml = state.flash ? `<div class="al ${esc(state.flash.type)}">${esc(state.flash.msg)}</div>` : '';
  let content = '';

  if (state.view === 'overview') {
    const s = b.stats || {};
    content = `
      <h1>${role === 'admin' ? 'Institutional Administration Overview' : role === 'faculty' ? 'Faculty Consultation Overview' : 'Student Consultation Overview'}</h1>
      <p class="mu">Persistent Shared Database &middot; Real-time synchronized across all devices</p>
      <div class="grid-4" style="margin-top:16px;">
        <div class="card"><div class="mu">Active Faculty</div><div class="stat-val">${s.active_faculty ?? 0}</div></div>
        <div class="card"><div class="mu">Registered Students</div><div class="stat-val">${s.registered_students ?? 0}</div></div>
        <div class="card"><div class="mu">Upcoming Confirmed</div><div class="stat-val">${s.upcoming_appointments ?? 0}</div></div>
        <div class="card"><div class="mu">Meetings Completed</div><div class="stat-val">${s.meetings_held ?? 0}</div></div>
      </div>
      ${role === 'admin' && pendingFacCount > 0 ? `
        <div class="al" style="margin-top:16px;">
          <strong>${pendingFacCount} pending faculty registration(s)</strong> awaiting your approval.
          <button class="b1" style="margin-left:10px;" onclick="state.view='facs';render()">Review Pending Faculty</button>
        </div>` : ''}
      <h2>Recent Appointments</h2>
      ${(b.appointments || []).slice(0, 6).map(a => `
        <div class="t">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong>${esc(a.appointment_date)} &middot; ${esc(a.start_time)}–${esc(a.end_time)}</strong>
            <span class="bd ${a.appointment_status==='confirmed'||a.appointment_status==='completed'?'ok':a.appointment_status.includes('cancel')||a.appointment_status==='disputed'?'er':'wn'}">${esc(a.appointment_status)}</span>
          </div>
          <div class="mu" style="margin-top:4px;">
            Faculty: ${esc(facMap[a.faculty_id]?.faculty_name || a.faculty_id)} &middot;
            Student: ${esc(stuMap[a.student_id]?.student_name || a.student_id)} &middot;
            Reason: ${esc(a.custom_reason || rsnMap[a.reason_id] || a.reason_id)}
          </div>
        </div>`).join('') || '<div class="card mu">No appointments recorded yet.</div>'}
    `;
  } else if (state.view === 'book' && role === 'student') {
    content = `
      <h1>Find Faculty & Book Consultation</h1>
      <div class="card">
        <form onsubmit="submitBooking(event)">
          <div class="grid-2">
            <div>
              <label>Select Faculty Member</label>
              <select id="book-fac" onchange="state.selectedFacultyId=this.value;loadSlots()">
                ${(b.faculty || []).map(f => `<option value="${esc(f.faculty_id)}" ${f.faculty_id===state.selectedFacultyId?'selected':''}>${esc(f.faculty_name)} (${esc(deptMap[f.department_id] || f.department_id)})</option>`).join('')}
              </select>
            </div>
            <div>
              <label>Consultation Date</label>
              <input type="date" id="book-date" value="${esc(state.selectedDate)}" onchange="state.selectedDate=this.value;loadSlots()" />
            </div>
          </div>
          <div style="margin-top:10px;">
            <button type="button" class="b2" onclick="loadSlots()">Check Available Slots</button>
          </div>
          <div class="slots">
            ${state.slots.length === 0
              ? '<span class="mu">Click "Check Available Slots" or pick another weekday with configured office hours.</span>'
              : state.slots.map((sl, idx) => `
                <button type="button" class="sl ${state.selectedSlot?.s===sl.s?'selected':''}" ${sl.st!=='open'?'disabled':''}
                  onclick="state.selectedSlot=state.slots[${idx}];render()">
                  ${esc(sl.s)}–${esc(sl.e)} (${esc(sl.st)})
                </button>`).join('')}
          </div>
          <label>Consultation Reason</label>
          <select id="book-reason">
            ${(b.reasons || []).map(r => `<option value="${esc(r.reason_id)}">${esc(r.reason_name)}</option>`).join('')}
          </select>
          <label>Brief Message / Agenda</label>
          <textarea id="book-msg" rows="2" placeholder="Describe your topic or doubt..."></textarea>
          <div style="margin-top:14px;">
            <button class="b1" type="submit">Confirm Appointment Booking</button>
          </div>
        </form>
      </div>`;
  } else if (state.view === 'invites' && role === 'student') {
    const invites = (b.appointments || []).filter(a => a.appointment_status === 'pending_student_confirmation');
    content = `
      <h1>Faculty Meeting Invitations</h1>
      ${invites.length === 0 ? '<div class="card mu">No pending faculty invitations.</div>' : invites.map(a => `
        <div class="card">
          <strong>${esc(facMap[a.faculty_id]?.faculty_name || a.faculty_id)}</strong> invited you on <strong>${esc(a.appointment_date)}</strong> (${esc(a.start_time)}–${esc(a.end_time)})
          <div class="mu" style="margin:6px 0;">${esc(a.student_message)}</div>
          <div class="row-actions">
            <button class="b4" onclick="respondInvite('${esc(a.appointment_id)}', 'accept')">Accept Invitation</button>
            <button class="b3" onclick="respondInvite('${esc(a.appointment_id)}', 'decline')">Decline</button>
          </div>
        </div>`).join('')}`;
  } else if (state.view === 'schedule' && role === 'faculty') {
    content = `
      <h1>Schedule Meeting with Student</h1>
      <div class="card">
        ${(b.students || []).length === 0 ? '<div class="al">No active students registered yet. Students will appear here once they register.</div>' : `
        <form onsubmit="submitScheduleMeeting(event)">
          <div class="grid-2">
            <div>
              <label>Select Student</label>
              <select id="inv-student" required>
                ${(b.students || []).map(s => `<option value="${esc(s.student_id)}">${esc(s.student_name)} (${esc(s.usn)})</option>`).join('')}
              </select>
            </div>
            <div>
              <label>Reason</label>
              <select id="inv-reason">
                ${(b.reasons || []).map(r => `<option value="${esc(r.reason_id)}">${esc(r.reason_name)}</option>`).join('')}
              </select>
            </div>
          </div>
          <label>Custom Topic (optional)</label>
          <input id="inv-custom" placeholder="e.g. Project Milestone Review" />
          <div class="grid-2">
            <div><label>Date</label><input id="inv-date" type="date" required value="${esc(state.selectedDate)}" /></div>
            <div class="grid-2">
              <div><label>Start Time</label><input id="inv-start" type="time" required value="13:00" /></div>
              <div><label>End Time</label><input id="inv-end" type="time" required value="13:15" /></div>
            </div>
          </div>
          <label>Message to Student</label>
          <textarea id="inv-msg" rows="2" required placeholder="Please meet in my cabin..."></textarea>
          <div style="margin-top:14px;"><button class="b1" type="submit">Send Meeting Invitation</button></div>
        </form>`}
      </div>`;
  } else if (state.view === 'timetable' && role === 'faculty') {
    const myTT = (b.timetable || []).filter(t => t.faculty_id === state.me.uid);
    const myAvl = (b.availability || []).filter(a => a.faculty_id === state.me.uid);
    content = `
      <h1>My Teaching Timetable & Office Hours</h1>
      <h2>Teaching Classes</h2>
      ${myTT.map(t => `<div class="t"><strong>${esc(t.day_of_week)}</strong> ${esc(t.start_time)}–${esc(t.end_time)} &middot; ${esc(t.course_name)} (${esc(t.classroom)})</div>`).join('') || '<div class="card mu">No classes scheduled yet.</div>'}
      <h2>Consultation Availability</h2>
      ${myAvl.map(a => `<div class="t"><strong>${esc(a.day_of_week)}</strong> ${esc(a.start_time)}–${esc(a.end_time)} (${a.slot_duration_minutes} min slots) &middot; ${esc(a.location)}</div>`).join('') || '<div class="card mu">No availability blocks configured yet.</div>'}
    `;
  } else if (state.view === 'appointments') {
    content = `
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <h1>${role === 'admin' ? 'All Institutional Appointments' : 'Appointments'}</h1>
        ${role === 'admin' ? `<a class="b2" href="/api/appointments/export-csv" target="_blank">Export CSV</a>` : ''}
      </div>
      ${(b.appointments || []).map(a => `
        <div class="card">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong>${esc(a.appointment_id)} &middot; ${esc(a.appointment_date)} (${esc(a.start_time)}–${esc(a.end_time)})</strong>
            <span class="bd ${a.appointment_status==='confirmed'||a.appointment_status==='completed'?'ok':a.appointment_status.includes('cancel')||a.appointment_status==='disputed'?'er':'wn'}">${esc(a.appointment_status)}</span>
          </div>
          <div class="mu" style="margin:6px 0;">
            Faculty: ${esc(facMap[a.faculty_id]?.faculty_name || a.faculty_id)} &middot;
            Student: ${esc(stuMap[a.student_id]?.student_name || a.student_id)} &middot;
            Location: ${esc(a.cabin_location_snapshot || '')}
          </div>
          ${a.student_message ? `<div style="margin-bottom:8px;">${esc(a.student_message)}</div>` : ''}
          <div class="row-actions">
            ${['confirmed', 'pending_student_confirmation'].includes(a.appointment_status) ? `<button class="b3" onclick="cancelApt('${esc(a.appointment_id)}')">Cancel</button>` : ''}
            ${['confirmed', 'awaiting_confirmation'].includes(a.appointment_status) && role !== 'admin' ? `
              <button class="b4" onclick="reportOutcome('${esc(a.appointment_id)}', 'meeting_happened')">Mark Meeting Happened</button>
              <button class="b2" onclick="reportOutcome('${esc(a.appointment_id)}', 'no_show')">Mark No-Show</button>` : ''}
            ${a.appointment_status === 'disputed' && role === 'admin' ? `
              <button class="b4" onclick="resolveDispute('${esc(a.appointment_id)}', 'meeting_happened')">Resolve: Happened</button>
              <button class="b3" onclick="resolveDispute('${esc(a.appointment_id)}', 'no_meeting')">Resolve: Not Held</button>` : ''}
          </div>
        </div>`).join('') || '<div class="card mu">No appointments found.</div>'}`;
  } else if (state.view === 'students' && role === 'admin') {
    content = `
      <h1>Student Directory Management</h1>
      <div class="card">
        <h3>Add Student Manually</h3>
        <form onsubmit="adminAddStudent(event)">
          <div class="grid-2">
            <div><label>Student Name</label><input id="adm-stu-name" required /></div>
            <div><label>USN</label><input id="adm-stu-usn" required placeholder="1VA25CI035" /></div>
          </div>
          <div class="grid-4">
            <div><label>Department</label><select id="adm-stu-dept">${(b.departments||[]).map(d=>`<option value="${esc(d.department_id)}">${esc(d.department_name)}</option>`).join('')}</select></div>
            <div><label>Semester</label><input id="adm-stu-sem" type="number" min="1" max="8" value="3" /></div>
            <div><label>Section</label><input id="adm-stu-sec" value="A" /></div>
            <div style="display:flex;align-items:flex-end;"><button class="b1" type="submit">Add Student</button></div>
          </div>
        </form>
      </div>
      <div class="card">
        <table>
          <thead><tr><th>ID</th><th>Name</th><th>USN</th><th>Department</th><th>Sem/Sec</th><th>Status</th></tr></thead>
          <tbody>
            ${(b.students || []).map(s => `
              <tr>
                <td class="mono">${esc(s.student_id)}</td>
                <td>${esc(s.student_name)}</td>
                <td class="mono">${esc(s.usn)}</td>
                <td>${esc(deptMap[s.department_id] || s.department_id)}</td>
                <td>Sem ${esc(s.semester)} / ${esc(s.section)}</td>
                <td><span class="bd ok">${esc(s.account_status)}</span></td>
              </tr>`).join('') || '<tr><td colspan="6" class="mu">No students added yet.</td></tr>'}
          </tbody>
        </table>
      </div>`;
  } else if (state.view === 'facs' && role === 'admin') {
    const pending = b.pending_faculty || [];
    content = `
      <h1>Faculty Management & Approvals</h1>
      <h2>Pending Faculty Registration Requests (${pending.length})</h2>
      <div class="card">
        <table data-testid="admin-pending-faculty-table">
          <thead><tr><th>Name</th><th>Email</th><th>Department</th><th>Status</th><th>Actions</th></tr></thead>
          <tbody>
            ${pending.length === 0
              ? '<tr><td colspan="5" class="mu">No pending faculty applications.</td></tr>'
              : pending.map(p => `
                <tr>
                  <td>${esc(p.full_name)}</td>
                  <td>${esc(p.email)}</td>
                  <td>${esc(deptMap[p.profile?.department_id] || p.profile?.department_id || '-')}</td>
                  <td><span class="bd wn">${esc(p.status)}</span></td>
                  <td class="row-actions">
                    <button class="b4" data-testid="admin-approve-faculty-button" onclick="decideFaculty('${esc(p.clerk_user_id)}', 'active')">Approve Faculty</button>
                    <button class="b3" data-testid="admin-reject-faculty-button" onclick="decideFaculty('${esc(p.clerk_user_id)}', 'rejected')">Reject</button>
                  </td>
                </tr>`).join('')}
          </tbody>
        </table>
      </div>

      <h2>Add Approved Faculty Directly</h2>
      <div class="card">
        <form onsubmit="adminAddFaculty(event)">
          <div class="grid-2">
            <div><label>Faculty Name</label><input id="adm-fac-name" required placeholder="Dr. Kavitha Rao" /></div>
            <div><label>Institutional Email</label><input id="adm-fac-email" type="email" required placeholder="kavitha@saividya.ac.in" /></div>
          </div>
          <div class="grid-4">
            <div><label>Department</label><select id="adm-fac-dept">${(b.departments||[]).map(d=>`<option value="${esc(d.department_id)}">${esc(d.department_name)}</option>`).join('')}</select></div>
            <div><label>Designation</label><input id="adm-fac-desig" required value="Assistant Professor" /></div>
            <div><label>Cabin Location</label><input id="adm-fac-cabin" required placeholder="C Block, Room 208" /></div>
            <div style="display:flex;align-items:flex-end;"><button class="b1" type="submit">Add Faculty</button></div>
          </div>
        </form>
      </div>

      <h2>Active & Registered Faculty Directory</h2>
      <div class="card">
        <table>
          <thead><tr><th>ID</th><th>Name</th><th>Email</th><th>Department</th><th>Cabin</th><th>Status</th></tr></thead>
          <tbody>
            ${(b.faculty || []).map(f => `
              <tr>
                <td class="mono">${esc(f.faculty_id)}</td>
                <td>${esc(f.faculty_name)}</td>
                <td>${esc(f.email)}</td>
                <td>${esc(deptMap[f.department_id] || f.department_id)}</td>
                <td>${esc(f.cabin_location)}</td>
                <td><span class="bd ${f.account_status==='active'?'ok':'wn'}">${esc(f.account_status)}</span></td>
              </tr>`).join('') || '<tr><td colspan="6" class="mu">No faculty members added yet.</td></tr>'}
          </tbody>
        </table>
      </div>`;
  } else if (state.view === 'schedules' && role === 'admin') {
    content = `
      <h1>Departments, Timetables & Consultation Hours</h1>
      <div class="grid-2">
        <div class="card">
          <h3>Departments</h3>
          <form onsubmit="adminAddDepartment(event)" style="display:flex;gap:8px;margin-bottom:12px;">
            <input id="new-dept-name" required placeholder="New Department Name" />
            <button class="b1" type="submit">Add</button>
          </form>
          ${(b.departments || []).map(d => `<div class="t"><span class="mono">${esc(d.department_id)}</span> &middot; ${esc(d.department_name)}</div>`).join('')}
        </div>

        <div class="card">
          <h3>Configure Faculty Consultation Slots</h3>
          <form onsubmit="adminAddAvailability(event)">
            <label>Faculty</label>
            <select id="avl-fac">${(b.faculty||[]).map(f=>`<option value="${esc(f.faculty_id)}">${esc(f.faculty_name)}</option>`).join('')}</select>
            <div class="grid-2">
              <div><label>Day of Week</label><select id="avl-day">${['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'].map(d=>`<option>${d}</option>`).join('')}</select></div>
              <div><label>Slot Duration (min)</label><input id="avl-dur" type="number" value="15" min="10" max="60" /></div>
            </div>
            <div class="grid-2">
              <div><label>Start Time</label><input id="avl-start" type="time" value="13:00" /></div>
              <div><label>End Time</label><input id="avl-end" type="time" value="14:00" /></div>
            </div>
            <label>Cabin Location</label>
            <input id="avl-loc" value="Faculty Cabin" />
            <div style="margin-top:12px;"><button class="b1" type="submit">Add Availability Block</button></div>
          </form>
        </div>
      </div>

      <div class="card">
        <h3>Add Teaching Class Block (Auto-prevents student booking clashes)</h3>
        <form onsubmit="adminAddTimetable(event)">
          <div class="grid-4">
            <div><label>Faculty</label><select id="tt-fac">${(b.faculty||[]).map(f=>`<option value="${esc(f.faculty_id)}">${esc(f.faculty_name)}</option>`).join('')}</select></div>
            <div><label>Day</label><select id="tt-day">${['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'].map(d=>`<option>${d}</option>`).join('')}</select></div>
            <div><label>Start</label><input id="tt-start" type="time" value="09:00" /></div>
            <div><label>End</label><input id="tt-end" type="time" value="11:00" /></div>
          </div>
          <div class="grid-4">
            <div><label>Course Name</label><input id="tt-course" required placeholder="Python Programming" /></div>
            <div><label>Classroom</label><input id="tt-room" value="CR-101" /></div>
            <div><label>Section</label><input id="tt-sec" value="A" /></div>
            <div style="display:flex;align-items:flex-end;"><button class="b1" type="submit">Add Class Block</button></div>
          </div>
        </form>
      </div>`;
  } else if (state.view === 'notifications') {
    content = `
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <h1>Notifications</h1>
        <button class="b2" onclick="markAllRead()">Mark All Read</button>
      </div>
      ${(b.notifications || []).slice().reverse().map(n => `
        <div class="t" style="${n.read?'opacity:0.7;':'border-left:3px solid var(--ac);'}">
          <div>${esc(n.msg)}</div>
          <div class="mu" style="font-size:12px;">${esc(n.at)}</div>
        </div>`).join('') || '<div class="card mu">No notifications yet.</div>'}`;
  } else if (state.view === 'audit' && role === 'admin') {
    content = `
      <h1>System Audit Log</h1>
      <div class="card">
        <table>
          <thead><tr><th>Timestamp</th><th>Actor</th><th>Action</th><th>Reference</th></tr></thead>
          <tbody>
            ${(b.audit || []).slice().reverse().map(l => `
              <tr>
                <td class="mono">${esc(l.at)}</td>
                <td class="mono">${esc(l.actor)}</td>
                <td>${esc(l.action)}</td>
                <td class="mono">${esc(l.apt || '-')}</td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>`;
  }

  document.getElementById('app').innerHTML = `
    ${renderHeader()}
    <div class="layout">
      <aside class="side">
        ${navItems.map(item => `
          <button class="nav-btn ${state.view===item.id?'active':''}" data-a="go" data-i="${esc(item.id)}"
            onclick="state.view='${esc(item.id)}';setFlash(null,null)">
            <span>${esc(item.label)}</span>
          </button>`).join('')}
      </aside>
      <main class="main">
        ${flashHtml}
        ${content}
      </main>
    </div>`;
}

function render() {
  if (!state.me) {
    document.getElementById('app').innerHTML = renderAuth();
    return;
  }
  if (state.me.role !== 'admin' && (state.me.needs_profile || state.me.status !== 'active')) {
    document.getElementById('app').innerHTML = renderOnboardingOrPending();
    return;
  }
  renderPortal();
}

init();
