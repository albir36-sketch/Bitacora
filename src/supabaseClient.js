import { createClient } from "@supabase/supabase-js";

// Las variables de entorno de Vercel solo están definidas en producción. Para que las versiones
// de prueba (previews de Vercel) también funcionen, si faltan se usan la URL y la clave pública
// (anon) del proyecto. La clave anon es pública por diseño: ya va dentro del JavaScript que
// descarga cualquier navegador, y los datos los protegen las políticas RLS de Supabase.
const FALLBACK_URL = "https://zygefkneqmprshvlqksr.supabase.co";
const FALLBACK_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inp5Z2Vma25lcW1wcnNodmxxa3NyIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODg0MjMzNjMsImV4cCI6MjEwMzk5OTM2M30.f7fO0IK3mjA08J9h23FnEV6w0CcdBUC6Q44VlkjoJQg";

const url = import.meta.env.VITE_SUPABASE_URL || FALLBACK_URL;
const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY || FALLBACK_ANON_KEY;

export const supabase = createClient(url, anonKey);
