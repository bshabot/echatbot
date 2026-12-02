import React, { createContext, useContext, useState, useEffect } from 'react';
import { getSupabase, supabase } from '../utils/supabaseClient';

// Create Supabase Context
const SupabaseContext = createContext(null);


export default function SupabaseProvider({ children }) {
  const [session, setSession] = useState(null);
  const client = getSupabase();

  useEffect(() => {
    client.auth.getSession().then(({ data: { session } }) => {
      setSession(session);
    });

    const {
      data: { subscription },
    } = client.auth.onAuthStateChange((_event, session) => {
      setSession(session);
    });

    return () => subscription.unsubscribe();
  }, [client]);

  return (
    <SupabaseContext.Provider value={{ supabase: client, session }}>
      {children}
    </SupabaseContext.Provider>
  );
}

export const useSupabase = () => {
  const context = useContext(SupabaseContext);
  if (!context) {
    throw new Error('useSupabase must be used within a SupabaseProvider');
  }
  return context;
};

export const handleImageUpload = async (files) => {
  const imageUrls = [];
  for (const file of files) {
    // Unique prefix so same-named files never overwrite each other.
    const path = `public/${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${file.name}`;
    const { error } = await supabase.storage
      .from('echatbot')
      .upload(path, file);

    if (error) {
      console.error('Error uploading image:', error);
      continue;
    }

    const { data: publicURL } = supabase.storage
      .from('echatbot')
      .getPublicUrl(path);

    if (publicURL) {
      imageUrls.push(publicURL.publicUrl);
    }
  }
  return imageUrls;
};

const returnEmptyImageObject = () => {
  return {
    images: [],
    cad: [],
  };
};

export const getImages = async (entity, entityId) => {
  if (!entity || !entityId) {
    return returnEmptyImageObject();
  }
  const { data: imageData, error: imageError } = await supabase
    .from('entity_images')
    .select('*')
    .eq('entity', entity)
    .eq('entityId', entityId)
    .single();

  if (imageError) {
    console.log("no images", imageError);
  }

  if (!imageData || imageData.length === 0) {
    return returnEmptyImageObject();
  }
  return {
    ...imageData,
    images: imageData.images.map((url) => `${process.env.VITE_DB_HOST_URL}${url}`),
  };
};
