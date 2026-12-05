# FAC-CON — Faculty Appointment & Consultation Portal

## Quick Deploy to Render + Neon (5 Minutes)

1. **Upload this folder to a new GitHub repository** (e.g. `fac-con`).
2. **Create a Web Service on Render** (`https://render.com` -> New + -> Web Service -> connect your GitHub repo).
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
3. **Add these Environment Variables in Render:**
   - `NODE_ENV` = `production`
   - `DATABASE_URL` = *(Your Neon PostgreSQL connection string)*
   - `CLERK_PUBLISHABLE_KEY` = *(Your Clerk `pk_...` key)*
   - `CLERK_SECRET_KEY` = *(Your Clerk `sk_...` key)*
   - `ADMIN_EMAIL` = `dhanyashreep25.aiml@saividya.ac.in,facconfacultyconnect@gmail.com`
4. **Add your Render URL to Clerk:**
   - In Clerk Dashboard -> Domains / Allowed Origins, add your live `https://your-app.onrender.com` URL.
5. **Sign in as Admin:**
   - Sign in with `dhanyashreep25.aiml@saividya.ac.in` or `facconfacultyconnect@gmail.com` to open the Admin Portal and add your real departments, faculty, students, and consultation slots directly through the UI!
