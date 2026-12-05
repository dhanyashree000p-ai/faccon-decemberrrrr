const express = require('express');
const cors = require('cors');
const path = require('path');
const os = require('os');
const db = require('./db');
const { authenticateRequest } = require('./auth');
const { sendTransactionalEmail } = require('./emailer');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

app.use(async (req, res, next) => {
  try {
    await db.ready;
    next();
  } catch (error) {
    console.error('Database initialization failed:', error.message);
    res.status(503).json({ error: 'Database is not ready.' });
  }
});

function authView(auth) {
  const account = auth.account || {};
  return {
    authenticated: true,
    uid: account.profile_id || auth.clerk_user_id,
    clerk_user_id: auth.clerk_user_id,
    email: auth.email,
    role: account.role,
    status: account.status,
    email_verified: true,
    needs_profile: !account.profile_id && account.role !== 'admin',
    profile: db.getAuthProfile(account)
  };
}

async function getAuth(req) {
  if (!req.auth) req.auth = await authenticateRequest(req, db);
  return req.auth;
}

function accountIsActive(account) {
  return account?.role === 'admin' || (account?.profile_id && account.status === 'active');
}

async function protectedAuth(req, res, next) {
  try {
    const auth = await getAuth(req);
    if (!accountIsActive(auth.account)) {
      return res.status(403).json({ error: auth.account?.status === 'pending_approval' ? 'Faculty approval is still pending.' : 'Complete your FAC-CON profile before continuing.' });
    }
    req.headers['x-user-role'] = auth.account.role;
    req.headers['x-user-id'] = auth.account.profile_id || '';
    next();
  } catch (error) {
    res.status(error.message.includes('Authentication') || error.message.includes('token') || error.message.includes('verification') ? 401 : 503).json({ error: error.message });
  }
}

function roleGate(req, res, next) {
  const pathName = req.path;
  const adminMutation =
    ((pathName === '/students' || pathName.startsWith('/students/')) && !['GET'].includes(req.method) && !pathName.endsWith('/export-csv')) ||
    ((pathName === '/faculty' || pathName.startsWith('/faculty/')) && !['GET'].includes(req.method) && !pathName.endsWith('/export-csv')) ||
    ((pathName === '/departments' || pathName.startsWith('/departments/')) && req.method !== 'GET') ||
    (pathName === '/audit') || (pathName === '/stats') ||
    (pathName === '/appointments/export-csv') ||
    (pathName === '/appointments/' + pathName.split('/')[2] + '/resolve');
  if (adminMutation && req.auth?.account?.role !== 'admin') return res.status(403).json({ error: 'Administrative privilege required.' });
  if ((pathName === '/students' || pathName.startsWith('/students/')) && req.auth?.account?.role === 'student') {
    return res.status(403).json({ error: 'Students cannot access the student directory.' });
  }
  if (pathName === '/appointments/schedule-meeting' && !['faculty', 'admin'].includes(req.auth?.account?.role)) {
    return res.status(403).json({ error: 'Only approved faculty can schedule meetings.' });
  }
  if ((pathName === '/timetable' || pathName.startsWith('/timetable/') || pathName === '/availability' || pathName.startsWith('/availability/')) && req.method !== 'GET' && req.auth?.account?.role !== 'admin') {
    return res.status(403).json({ error: 'Only administrators can edit institutional schedules.' });
  }
  next();
}

app.get('/api/auth/config', (req, res) => {
  res.json({ enabled: Boolean(process.env.CLERK_PUBLISHABLE_KEY && process.env.CLERK_SECRET_KEY), publishable_key: process.env.CLERK_PUBLISHABLE_KEY || '' });
});

app.get('/api/auth/me', async (req, res) => {
  try {
    const auth = await getAuth(req);
    res.json(authView(auth));
  } catch (error) {
    res.status(401).json({ authenticated: false, error: error.message });
  }
});

app.post('/api/auth/profile', async (req, res) => {
  try {
    const auth = await getAuth(req);
    if (auth.account.profile_id || auth.account.role === 'admin') return res.status(409).json({ error: 'Your FAC-CON profile is already registered.' });
    const role = req.body.role;
    const profile = db.createAuthProfile({ clerk_user_id: auth.clerk_user_id, email: auth.email, full_name: String(req.body.full_name || auth.full_name || '').trim(), role, ...req.body });
    if (role === 'faculty') {
      sendTransactionalEmail({ to: auth.email, subject: 'FAC-CON faculty application received', message: 'Your FAC-CON faculty application was received and is waiting for administrator approval.' }).catch(() => {});
    }
    res.status(201).json({ ...authView({ ...auth, account: profile }) });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.get('/api/auth/admin/faculty-pending', async (req, res) => {
  try {
    const auth = await getAuth(req);
    if (auth.account.role !== 'admin') return res.status(403).json({ error: 'Administrative privilege required.' });
    res.json(db.getPendingFacultyAuthUsers());
  } catch (error) {
    res.status(401).json({ error: error.message });
  }
});

app.post('/api/auth/admin/faculty/:clerkUserId/decision', async (req, res) => {
  try {
    const auth = await getAuth(req);
    if (auth.account.role !== 'admin') return res.status(403).json({ error: 'Administrative privilege required.' });
    const result = db.decideFaculty(req.params.clerkUserId, req.body.decision);
    sendTransactionalEmail({ to: result.user.email, subject: `FAC-CON faculty application ${req.body.decision}`, message: req.body.decision === 'active' ? 'Your FAC-CON faculty application was approved. You can now sign in to access faculty features.' : 'Your FAC-CON faculty application was not approved. Please contact Academic Affairs for assistance.' }).catch(() => {});
    res.json(result);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.use('/api', (req, res, next) => {
  if (req.path === '/events') return next();
  protectedAuth(req, res, () => roleGate(req, res, next));
});

function getNetworkIps() {
  const interfaces = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        ips.push(iface.address);
      }
    }
  }
  return ips;
}

function parseCSV(text) {
  const lines = text.split(/\r?\n/).filter(line => line.trim().length > 0);
  if (lines.length < 2) return [];
  const headers = lines[0].split(',').map(h => h.trim().replace(/^"|"$/g, ''));
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const values = lines[i].match(/(".*?"|[^",\s]+)(?=\s*,|\s*$)/g) || lines[i].split(',');
    const obj = {};
    headers.forEach((h, idx) => {
      let val = values[idx] || '';
      val = val.trim().replace(/^"|"$/g, '').replace(/""/g, '"');
      obj[h] = val;
    });
    rows.push(obj);
  }
  return rows;
}

function toCSV(headers, rows) {
  const headerLine = headers.map(h => `"${h.label}"`).join(',');
  const rowLines = rows.map(r => {
    return headers.map(h => {
      const val = r[h.key] ?? '';
      return `"${String(val).replace(/"/g, '""')}"`;
    }).join(',');
  });
  return [headerLine, ...rowLines].join('\n');
}

const sseClients = new Set();

app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const client = { res, id: Date.now() + Math.random() };
  sseClients.add(client);

  res.write(`data: ${JSON.stringify({ type: 'connected', time: new Date().toISOString() })}\n\n`);

  req.on('close', () => {
    sseClients.delete(client);
  });
});

db.subscribe(event => {
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const client of sseClients) {
    try {
      client.res.write(payload);
    } catch (err) {
      sseClients.delete(client);
    }
  }
});

app.get('/api/bootstrap', (req, res) => {
  try {
    const role = req.auth.account.role;
    const uid = req.auth.account.profile_id;

    const data = {
      departments: db.getDepartments(),
      students: role === 'student' ? [] : db.getStudents(),
      faculty: role === 'admin' ? db.getFaculty() : db.getFaculty().filter(f => !['pending_approval', 'rejected'].includes(f.account_status)),
      reasons: db.getReasons(),
      timetable: db.getTimetable(),
      availability: db.getAvailability(),
      appointments: db.getAppointments(role, uid),
      reports: db.data.reports || [],
      ratings: db.data.ratings || [],
      pending_faculty: role === 'admin' ? db.getPendingFacultyAuthUsers() : [],
      notifications: (role && uid) ? db.getNotifications(role, uid) : [],
      stats: db.getStats(),
      network: {
        ips: getNetworkIps(),
        port: PORT
      }
    };
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/students', (req, res) => {
  try {
    res.json(db.getStudents(req.query));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/students', (req, res) => {
  try {
    res.status(201).json(db.addStudent(req.body));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/students/:id', (req, res) => {
  try {
    res.json(db.updateStudent(req.params.id, req.body));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/students/:id', (req, res) => {
  try {
    res.json(db.deleteOrArchiveStudent(req.params.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/students/import-csv', (req, res) => {
  try {
    const csvContent = req.body.csv;
    if (!csvContent) return res.status(400).json({ error: 'CSV content is required' });

    const rows = parseCSV(csvContent);
    if (!rows.length) return res.status(400).json({ error: 'No data rows found in CSV' });

    let createdCount = 0;
    const errors = [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      try {
        db.addStudent({
          student_name: row.student_name || row.Name || row.name,
          usn: row.usn || row.USN,
          dob: row.dob || row.DOB || '2005-01-01',
          department_id: row.department_id || row.department || 'DEPT001',
          semester: row.semester || row.sem || 3,
          section: row.section || row.sec || 'A',
          account_status: row.account_status || 'active'
        });
        createdCount++;
      } catch (e) {
        errors.push(`Row ${i + 2}: ${e.message}`);
      }
    }

    res.json({ success: true, createdCount, errors });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/students/export-csv', (req, res) => {
  try {
    const students = db.getStudents();
    const headers = [
      { key: 'student_id', label: 'student_id' },
      { key: 'student_name', label: 'student_name' },
      { key: 'usn', label: 'usn' },
      { key: 'dob', label: 'dob' },
      { key: 'department_id', label: 'department_id' },
      { key: 'semester', label: 'semester' },
      { key: 'section', label: 'section' },
      { key: 'account_status', label: 'account_status' }
    ];
    const csv = toCSV(headers, students);
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="students.csv"');
    res.send(csv);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/faculty', (req, res) => {
  try {
    res.json(db.getFaculty(req.query));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/faculty', (req, res) => {
  try {
    res.status(201).json(db.addFaculty(req.body));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/faculty/:id', (req, res) => {
  try {
    res.json(db.updateFaculty(req.params.id, req.body));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/faculty/:id', (req, res) => {
  try {
    res.json(db.deleteOrArchiveFaculty(req.params.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/faculty/import-csv', (req, res) => {
  try {
    const csvContent = req.body.csv;
    if (!csvContent) return res.status(400).json({ error: 'CSV content is required' });

    const rows = parseCSV(csvContent);
    if (!rows.length) return res.status(400).json({ error: 'No data rows found in CSV' });

    let createdCount = 0;
    const errors = [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      try {
        db.addFaculty({
          faculty_name: row.faculty_name || row.Name || row.name,
          department_id: row.department_id || row.department || 'DEPT001',
          designation: row.designation || 'Assistant Professor',
          cabin_location: row.cabin_location || row.cabin || 'A Block, Room 101',
          email: row.email,
          office_hours: row.office_hours,
          account_status: row.account_status || 'active'
        });
        createdCount++;
      } catch (e) {
        errors.push(`Row ${i + 2}: ${e.message}`);
      }
    }

    res.json({ success: true, createdCount, errors });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/faculty/export-csv', (req, res) => {
  try {
    const faculty = db.getFaculty();
    const headers = [
      { key: 'faculty_id', label: 'faculty_id' },
      { key: 'faculty_name', label: 'faculty_name' },
      { key: 'department_id', label: 'department_id' },
      { key: 'designation', label: 'designation' },
      { key: 'cabin_location', label: 'cabin_location' },
      { key: 'email', label: 'email' },
      { key: 'office_hours', label: 'office_hours' },
      { key: 'account_status', label: 'account_status' }
    ];
    const csv = toCSV(headers, faculty);
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="faculty.csv"');
    res.send(csv);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/departments', (req, res) => {
  res.json(db.getDepartments());
});

app.post('/api/departments', (req, res) => {
  try {
    res.status(201).json(db.addDepartment(req.body));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/departments/:id', (req, res) => {
  try {
    res.json(db.updateDepartment(req.params.id, req.body));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/timetable', (req, res) => {
  res.json(db.getTimetable(req.query.faculty_id));
});

app.post('/api/timetable', (req, res) => {
  try {
    res.status(201).json(db.addTimetableEntry(req.body));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/timetable/:id', (req, res) => {
  try {
    res.json(db.deleteTimetableEntry(req.params.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/availability', (req, res) => {
  res.json(db.getAvailability(req.query.faculty_id));
});

app.post('/api/availability', (req, res) => {
  try {
    res.status(201).json(db.addAvailabilitySlot(req.body));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/availability/:id', (req, res) => {
  try {
    res.json(db.deleteAvailabilitySlot(req.params.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/slots', (req, res) => {
  try {
    const { faculty_id, date, student_id } = req.query;
    if (!faculty_id || !date) return res.status(400).json({ error: 'faculty_id and date are required' });
    res.json(db.computeFacultySlots(faculty_id, date, student_id));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/appointments', (req, res) => {
  try {
    const role = req.headers['x-user-role'] || req.query.role;
    const uid = req.headers['x-user-id'] || req.query.uid;
    res.json(db.getAppointments(role, uid, req.query));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/appointments/book', (req, res) => {
  try {
    const role = req.headers['x-user-role'] || req.body.role;
    const uid = req.headers['x-user-id'] || req.body.student_id;
    if (role !== 'student' && role !== 'admin') {
      return res.status(403).json({ error: 'Only students can book student consultations' });
    }
    const apt = db.bookAppointmentByStudent({
      student_id: uid,
      faculty_id: req.body.faculty_id,
      reason_id: req.body.reason_id,
      appointment_date: req.body.appointment_date,
      start_time: req.body.start_time,
      end_time: req.body.end_time,
      student_message: req.body.student_message
    });
    res.status(201).json(apt);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/appointments/schedule-meeting', (req, res) => {
  try {
    const role = req.headers['x-user-role'] || req.body.role;
    const uid = req.headers['x-user-id'] || req.body.faculty_id;
    if (role !== 'faculty' && role !== 'admin') {
      return res.status(403).json({ error: 'Only faculty members can schedule meetings with students' });
    }
    const apt = db.scheduleMeetingByFaculty({
      faculty_id: uid,
      student_id: req.body.student_id,
      reason_id: req.body.reason_id,
      custom_reason: req.body.custom_reason,
      appointment_date: req.body.appointment_date,
      start_time: req.body.start_time,
      end_time: req.body.end_time,
      message: req.body.message
    });
    res.status(201).json(apt);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/appointments/:id/accept', (req, res) => {
  try {
    const role = req.headers['x-user-role'] || req.body.role;
    const uid = req.headers['x-user-id'] || req.body.student_id;
    if (role !== 'student') {
      return res.status(403).json({ error: 'Only the invited student can accept this meeting' });
    }
    res.json(db.acceptMeetingInvitation(req.params.id, uid));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/appointments/:id/decline', (req, res) => {
  try {
    const role = req.headers['x-user-role'] || req.body.role;
    const uid = req.headers['x-user-id'] || req.body.student_id;
    if (role !== 'student') {
      return res.status(403).json({ error: 'Only the invited student can decline this meeting' });
    }
    res.json(db.declineMeetingInvitation(req.params.id, uid, req.body.reason));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/appointments/:id/cancel', (req, res) => {
  try {
    const actor_role = req.headers['x-user-role'] || req.body.role;
    const actor_id = req.headers['x-user-id'] || req.body.uid;
    if (!actor_role || !actor_id) {
      return res.status(401).json({ error: 'Authentication required to cancel appointment' });
    }
    res.json(db.cancelAppointment(req.params.id, { actor_role, actor_id, reason: req.body.reason }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/appointments/:id/report', (req, res) => {
  try {
    const actor_role = req.headers['x-user-role'] || req.body.role;
    const actor_id = req.headers['x-user-id'] || req.body.uid;
    res.json(db.reportOutcome(req.params.id, { actor_role, actor_id, outcome: req.body.outcome }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/appointments/:id/rate', (req, res) => {
  try {
    const actor_role = req.headers['x-user-role'] || req.body.role;
    const actor_id = req.headers['x-user-id'] || req.body.uid;
    res.json(db.rateMeeting(req.params.id, { actor_role, actor_id, rating: req.body.rating }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/appointments/:id/resolve', (req, res) => {
  try {
    const role = req.headers['x-user-role'] || req.body.role;
    if (role !== 'admin') {
      return res.status(403).json({ error: 'Administrative privilege required to resolve disputes' });
    }
    res.json(db.resolveDispute(req.params.id, { outcome: req.body.outcome, admin_id: req.headers['x-user-id'] || req.body.uid || 'ADM0001' }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/appointments/export-csv', (req, res) => {
  try {
    const apts = db.getAppointments();
    const studentsMap = Object.fromEntries(db.getStudents().map(s => [s.student_id, s]));
    const facultyMap = Object.fromEntries(db.getFaculty().map(f => [f.faculty_id, f]));
    const deptMap = Object.fromEntries(db.getDepartments().map(d => [d.department_id, d.department_name]));
    const reasonsMap = Object.fromEntries(db.getReasons().map(r => [r.reason_id, r.reason_name]));

    const rows = apts.map(a => ({
      appointment_id: a.appointment_id,
      appointment_date: a.appointment_date,
      start_time: a.start_time,
      end_time: a.end_time,
      faculty_name: facultyMap[a.faculty_id]?.faculty_name || a.faculty_id,
      department: deptMap[facultyMap[a.faculty_id]?.department_id] || '',
      student_name: studentsMap[a.student_id]?.student_name || a.student_id,
      student_usn: studentsMap[a.student_id]?.usn || '',
      reason: a.custom_reason || reasonsMap[a.reason_id] || a.reason_id,
      initiated_by: a.initiated_by || 'student',
      status: a.appointment_status,
      outcome: a.meeting_outcome || '',
      cabin_location: a.cabin_location_snapshot || ''
    }));

    const headers = [
      { key: 'appointment_id', label: 'appointment_id' },
      { key: 'appointment_date', label: 'date' },
      { key: 'start_time', label: 'start_time' },
      { key: 'end_time', label: 'end_time' },
      { key: 'faculty_name', label: 'faculty' },
      { key: 'department', label: 'department' },
      { key: 'student_name', label: 'student' },
      { key: 'student_usn', label: 'usn' },
      { key: 'reason', label: 'reason' },
      { key: 'initiated_by', label: 'initiated_by' },
      { key: 'status', label: 'status' },
      { key: 'outcome', label: 'outcome' },
      { key: 'cabin_location', label: 'cabin_location' }
    ];

    const csv = toCSV(headers, rows);
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="fac-con-appointments.csv"');
    res.send(csv);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/notifications', (req, res) => {
  const role = req.headers['x-user-role'] || req.query.role;
  const uid = req.headers['x-user-id'] || req.query.uid;
  if (!role || !uid) return res.json([]);
  res.json(db.getNotifications(role, uid));
});

app.post('/api/notifications/:id/read', (req, res) => {
  const own = db.getNotifications(req.headers['x-user-role'], req.headers['x-user-id']).some(x => x.id === req.params.id);
  if (!own) return res.status(404).json({ error: 'Notification not found' });
  res.json(db.markNotificationRead(req.params.id) || { success: true });
});

app.post('/api/notifications/read-all', (req, res) => {
  const role = req.headers['x-user-role'] || req.body.role;
  const uid = req.headers['x-user-id'] || req.body.uid;
  res.json(db.markAllNotificationsRead(role, uid));
});

app.get('/api/audit', (req, res) => {
  res.json(db.getAudit());
});

app.get('/api/stats', (req, res) => {
  res.json(db.getStats());
});

app.use(express.static(path.join(__dirname, 'public')));

app.use((req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`FAC-CON Server running on port ${PORT}`);
});

module.exports = { app, server };
