import { Firestore } from "@google-cloud/firestore";

/**
 * On Google's servers the project and its credentials are found automatically.
 * Elsewhere, set FIRESTORE_EMULATOR_HOST for the local emulator, or
 * GOOGLE_CLOUD_PROJECT to reach the real thing with your own gcloud login.
 */
export const openDb = (projectId?: string): Firestore => new Firestore(projectId ? { projectId } : {});
